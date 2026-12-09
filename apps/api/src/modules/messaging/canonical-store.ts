import { isDomainlessEvolutionTarget } from '../evolution/evolution-receipt-key.js';
import { createOutboundObservationGate } from './outbound-observation-gate.js';
import { wellFormedPresentation } from './well-formed-presentation.js';
import { enterCanonicalWorkspaceTransaction } from './canonical-boundary.js';
import type { CanonicalObservation } from '@prisma/client';
import { createCanonicalReads, resolveProviderReferenceInTransaction } from './canonical-resolution.js';
import { newCanonicalMessagePresentation, type CanonicalPresentationOptions } from './canonical-history-presentation.js';
import { StaleMessagingSourceError } from './canonical-source.js';
import { enterCanonicalTransaction } from './canonical-boundary.js';
import { createCanonicalReducers, type ActionEvent } from './canonical-reducers.js';
import { json, stable, equal, sha, scopeOf, nativeLookupTuple } from './canonical-values.js';
import { enrichPresentation, mergeStructuredContent } from './canonical-presentation.js';
import { collectOutboundProofSetInTransaction } from './outbound-proof-set.js';
import { Prisma, type PrismaClient, type Message, type CanonicalChat, type CanonicalMessageIdentity, type CanonicalNativeAlias } from '@prisma/client';
import type { NormalizedMessagingEvent, TrustedMessagingContext } from './normalized-event.js';
import { normalizeChatAddress, record, type WhatsAppMessageKey } from './whatsapp-identity.js';
import { buildPhoneLookupCandidates, normalizePhoneForStorage } from '../contacts/phone-normalization.js';

export interface CanonicalStoreOptions {
  /** Durable ingress key, required when the provider has no event ID. Never a message body/time key. */
  receiptKey: string;
  presentation?: CanonicalPresentationOptions;
  /** Certification from the persistent ingress frontier, not inferred from the mode's name. */
  recoveredLiveEligible?: boolean;
  /** Exact provider lookup supplied by a trusted caller. No body/time or global raw-ID adoption. */
  adoption?: { messageId: string; key: WhatsAppMessageKey; source: 'provider_exact_lookup' };
  /** Owned GOWS history snapshot: template's native main text, before the UI renderer adds button labels. */
  wahaTemplateSnapshot?: { nativeId: string; body: string };
}
export interface CanonicalStoreResult {
  outcome: 'created' | 'duplicate' | 'enriched' | 'held'; observationId: string; messageId: string | null;
  conversationId: string | null; chatId: string | null; identityId: string | null;
  allowOperationalEffects: boolean; reconciliationReasons: string[]; changes: string[];
  conflictingMessageIds?: string[]; actionId?: string;
}
export type { CanonicalRevisionEvidence, CanonicalSnapshotEvidence } from './canonical-reducers.js';
/** Held reasons that a later fact (a journaled send, a message that arrives later) can resolve by replay. */
export const REPLAYABLE_HOLDS = ['legacy_identity_requires_adoption', 'target_missing'];
type Tx = Prisma.TransactionClient;
type Scope = { workspaceId: string; channelId: string };
type MessageEvent = Extract<NormalizedMessagingEvent, { kind: 'message' }>;

function wahaLiveMessageFact(payload: unknown) {
  const { context, providerEventId, pushName, ctwa, ...fact } = record(payload);
  const media = record(fact.media);
  if (media.hasMedia !== true) return fact;
  // Availability and URLs change as WAHA downloads the same native attachment.
  const { url, state, errorCode, ...descriptor } = media;
  const { mediaUrl, ...content } = record(fact.content);
  return { ...fact, media: descriptor, content };
}

function sameWahaHistoryFact(a: Record<string, unknown>, b: Record<string, unknown>) {
  const ac = record(a.content), bc = record(b.content), al = record(ac.location), bl = record(bc.location);
  if (!Object.keys(al).length || !Object.keys(bl).length) return equal(a, b);
  const location = { ...bl };
  // The JSONB/provider roundtrip can move a coordinate by one rounding unit.
  // Compare coordinates only. The exact key, address proofs and other facts still have to match.
  for (const key of ['latitude', 'longitude']) {
    const x = al[key], y = bl[key];
    if (typeof x === 'number' && typeof y === 'number' && Number.isFinite(x) && Number.isFinite(y)
      && Math.abs(x - y) <= Number.EPSILON * Math.max(1, Math.abs(x), Math.abs(y))) location[key] = x;
  }
  return equal(a, { ...b, content: { ...bc, location } });
}
/** One event per transaction. Every canonical writer acquires the workspace lock FIRST.
 * This deliberately serializes Contact creation across channels and late identity merges.
 * Call first inside a READ COMMITTED transaction; stronger snapshot isolation is rejected.
 * Do not wrap a history batch or network I/O in this transaction. Legacy writers are not
 * coordinated until 2a.3; this store is currently disconnected from runtime.
 */
export function createCanonicalStore({ hash = sha }: { hash?: (value: string) => string } = {}) {
  function digest(value: unknown) {
    const result = hash(stable(value));
    if (!/^[a-f0-9]{1,64}$/.test(result)) throw new Error('Invalid canonical hash');
    return result;
  }
  const lockAndScope = enterCanonicalTransaction;
  const outboundGate = createOutboundObservationGate({ hash });
  async function graph(tx: Tx, scope: Scope) {
    const rows = await tx.canonicalAddress.findMany({ where: scope });
    const parents = new Map(rows.map(r => [r.id, r.redirectId]));
    function root(id: string) {
      const seen = new Set<string>();
      while (parents.get(id)) {
        if (seen.has(id)) throw new Error('Canonical address redirect cycle');
        seen.add(id); id = parents.get(id)!;
      }
      if (!parents.has(id)) throw new Error('Invalid canonical address scope');
      return id;
    }
    return { root, family: (id: string) => rows.filter(r => root(r.id) === root(id)).map(r => r.id) };
  }
  async function address(tx: Tx, scope: Scope, value: string) {
    const normalized = normalizeChatAddress(value);
    if (!normalized) throw new Error('Invalid canonical address');
    const alias = await tx.canonicalAddressAlias.findUnique({ where: { workspaceId_channelId_address: { ...scope, address: normalized } } });
    if (alias) return (await graph(tx, scope)).root(alias.addressId);
    const created = await tx.canonicalAddress.create({ data: scope });
    await tx.canonicalAddressAlias.create({ data: { ...scope, addressId: created.id, address: normalized } });
    return created.id;
  }
  /** Every conversation that claims the chat: contacts whose phone is any alias in the address family plus the
   * members already recorded. More than one claimant means no conversation may operate it without a decision. */
  async function claimants(tx: Tx, scope: Scope, addressId: string) {
    const g = await graph(tx, scope), root = g.root(addressId), family = g.family(root);
    let result = await tx.canonicalChat.findUnique({ where: { workspaceId_channelId_addressId: { ...scope, addressId: root } } });
    if (!result) result = await tx.canonicalChat.create({ data: { ...scope, addressId: root } });
    const aliases = await tx.canonicalAddressAlias.findMany({ where: { ...scope, addressId: { in: family } } });
    const phones = [...new Set(aliases.flatMap(a => a.address.endsWith('@s.whatsapp.net') ? buildPhoneLookupCandidates(a.address.split('@')[0]!) : [a.address]))];
    const contacts = await tx.contact.findMany({ where: { workspaceId: scope.workspaceId, phone: { in: phones } }, orderBy: { id: 'asc' } });
    const existing = await tx.conversation.findMany({ where: { ...scope, contactId: { in: contacts.map(c => c.id) } } });
    const familyChats = await tx.canonicalChat.findMany({ where: { ...scope, addressId: { in: family } } });
    const members = await tx.canonicalChatMember.findMany({ where: { ...scope, chatId: { in: familyChats.map(c => c.id) } } });
    const ids = new Set([...existing.map(c => c.id), ...members.map(m => m.conversationId)]);
    return { root, family, result, aliases, contacts, familyChats, ids };
  }
  async function chat(tx: Tx, scope: Scope, addressId: string, createConversation: boolean, name: string | null = null, historical = false): Promise<CanonicalChat> {
    const { family, aliases, contacts, familyChats, ids, ...claimed } = await claimants(tx, scope, addressId);
    let result = claimed.result;
    if (ids.size === 0 && createConversation) {
      const preferred = aliases.find(a => a.address.endsWith('@s.whatsapp.net'))?.address ?? aliases[0]!.address;
      const phone = preferred.endsWith('@s.whatsapp.net') ? normalizePhoneForStorage(preferred.split('@')[0]!) : preferred;
      const contact = contacts.find(c => c.phone === phone) ?? contacts[0]
        ?? await tx.contact.create({ data: { workspaceId: scope.workspaceId, phone, name, isGroup: preferred.endsWith('@g.us') } });
      const conversation = await tx.conversation.create({ data: { ...scope, contactId: contact.id, ...(historical ? { aiControlStatus: 'human_controlled' as const } : {}) } });
      ids.add(conversation.id);
    }
    for (const conversationId of ids) {
      await tx.canonicalChatMember.upsert({ where: { workspaceId_channelId_chatId_conversationId: { ...scope, chatId: result.id, conversationId } },
        create: { ...scope, chatId: result.id, conversationId, source: 'demonstrated_contact_address' }, update: {} });
    }
    // Preserve all original members and message origin FKs; only the root gets authority.
    await tx.canonicalChat.updateMany({ where: { ...scope, id: { in: familyChats.filter(c => c.id !== result!.id).map(c => c.id) } },
      data: { state: 'redirected', operationConversationId: null, reviewReason: 'address_redirect' } });
    // An operator's explicit choice holds only while the claimants are exactly those it was made for;
    // a new claimant puts the chat back under review instead of silently inheriting the decision.
    const resolution = ids.size > 1 ? await tx.canonicalChatAuthorityResolution.findUnique({ where: { workspaceId_channelId_chatId: { ...scope, chatId: result.id } } }) : null;
    const resolvedFor = Array.isArray(resolution?.memberConversationIds) ? new Set(resolution!.memberConversationIds as string[]) : new Set<string>();
    const resolved = !!resolution && ids.has(resolution.conversationId) && [...ids].every(id => resolvedFor.has(id));
    const state = ids.size > 1 && !resolved ? 'review' : 'active';
    const operationConversationId = ids.size === 1 ? [...ids][0]! : resolved ? resolution!.conversationId : null;
    if (result.state !== state || result.operationConversationId !== operationConversationId) {
      result = await tx.canonicalChat.update({ where: { id: result.id }, data: { state, operationConversationId,
        reviewReason: state === 'review' ? 'multiple_conversation_authorities' : null, revision: { increment: 1 } } });
    }
    return result;
  }
  function tuple(scope: Scope, chatId: string, key: WhatsAppMessageKey, senderId: string | null, provider: string) {
    return [scope.workspaceId, scope.channelId, chatId, key.identityFormat,
      key.identityFormat === 'provider_native' ? provider : '',
      key.identityFormat === 'provider_native' ? key.nativeId : key.rawId, key.direction, senderId ?? ''];
  }
  async function rekey(tx: Tx, scope: Scope, affectedAddressIds: string[]) {
    const g = await graph(tx, scope);
    const chats = await tx.canonicalChat.findMany({ where: scope });
    const chatById = new Map(chats.map(c => [c.id, c]));
    const rootChatByAddress = new Map(chats.map(c => [c.addressId, c]));
    const affectedChatIds = chats.filter(c => affectedAddressIds.includes(c.addressId)).map(c => c.id);
    const identities = await tx.canonicalMessageIdentity.findMany({ where: { ...scope, OR: [
      { chatId: { in: affectedChatIds } }, { senderAddressId: { in: affectedAddressIds } }
    ] } });
    for (const identity of identities) {
      const origin = chatById.get(identity.chatId)!;
      const rootChat = rootChatByAddress.get(g.root(origin.addressId))!;
      const fullTuple = [scope.workspaceId, scope.channelId, rootChat.id, identity.identityFormat,
        identity.providerScope, identity.rawId, identity.direction, identity.senderAddressId ? g.root(identity.senderAddressId) : ''];
      if (!equal(identity.fullTuple, fullTuple)) await tx.canonicalMessageIdentity.update({ where: { id: identity.id }, data: { fullTuple, tupleHash: digest(fullTuple) } });
    }
  }
  async function mappings(tx: Tx, event: Pick<NormalizedMessagingEvent, 'context' | 'addressMappings'>, observationId: string) {
    const scope = scopeOf(event.context);
    const seen = new Set<string>();
    const pairs: Array<{ a: string; b: string }> = [];
    for (const evidence of event.addressMappings) {
      const proofKey = stable(evidence);
      if (seen.has(proofKey)) continue;
      seen.add(proofKey);
      const lid = normalizeChatAddress(evidence.lid), pn = normalizeChatAddress(evidence.pn);
      if (!lid?.endsWith('@lid') || !pn?.endsWith('@s.whatsapp.net')
        || (event.context.provider === 'waha' ? evidence.source !== 'waha.lid_lookup'
          : evidence.source !== (evidence.role === 'chat' ? 'evolution.remoteJidAlt' : 'evolution.participantAlt'))) throw new Error('Invalid mapping evidence');
      const a = await address(tx, scope, lid), b = await address(tx, scope, pn);
      await tx.canonicalAddressEvidence.upsert({
        where: { observationId_lid_pn_role_source: { observationId, lid, pn, role: evidence.role, source: evidence.source } },
        create: { ...scope, observationId, ...evidence, lid, pn }, update: {}
      });
      pairs.push({ a, b });
    }
    if (!pairs.length) return;
    // Plan the whole batch against current persisted families. No redirect is
    // written until every prospective family satisfies the canonical PN rule.
    const current = await graph(tx, scope), planned = new Map<string, string>();
    function plannedRoot(id: string): string {
      while (planned.has(id)) id = planned.get(id)!;
      return id;
    }
    for (const { a, b } of pairs) {
      const x = plannedRoot(current.root(a)), y = plannedRoot(current.root(b));
      if (x !== y) {
        const [root, other] = [x, y].sort();
        planned.set(other!, root!);
      }
    }
    const families = new Map<string, Set<string>>();
    for (const { a, b } of pairs) {
      const root = plannedRoot(current.root(a)), family = families.get(root) ?? new Set<string>();
      for (const id of [...current.family(a), ...current.family(b)]) family.add(id);
      families.set(root, family);
    }
    let conflict = false;
    for (const family of families.values()) {
      const familyIds = [...family];
      const familyAliases = await tx.canonicalAddressAlias.findMany({ where: { ...scope, addressId: { in: familyIds } } });
      const pnAliases = new Set(familyAliases.filter(r => r.address.endsWith('@s.whatsapp.net')).map(r => r.address));
      const disputed = await tx.canonicalAddress.count({ where: { ...scope, id: { in: familyIds }, state: 'review' } });
      if (pnAliases.size > 1 || disputed) {
        await tx.canonicalAddress.updateMany({ where: { ...scope, id: { in: familyIds } }, data: { state: 'review', reviewReason: 'address_mapping_conflict' } });
        conflict = true;
      }
    }
    if (conflict) return 'address_mapping_conflict';
    for (const pair of pairs) {
      const g = await graph(tx, scope), a = g.root(pair.a), b = g.root(pair.b);
      if (a !== b) {
        // The representative is only an identity root, never a conversation authority.
        const [root, other] = [a, b].sort();
        await tx.canonicalAddress.update({ where: { id: other! }, data: { redirectId: root! } });
        const family = (await graph(tx, scope)).family(root!);
        if (await tx.canonicalChat.count({ where: { ...scope, addressId: { in: family } } })) await chat(tx, scope, root!, false);
        await rekey(tx, scope, family);
      }
    }
  }
  /** PN/LID pairs come from the complete set of immutable accepted/lookup facts.
   * Conservation of dispatch proof uses workspace boundary, including late sources. */
  async function applyDispatchMappingsInTransaction(tx: Tx, input: Scope & { resultId: string; token: string; lookupObservationId?: string }) {
    await enterCanonicalWorkspaceTransaction(tx, input.workspaceId);
    const scope = { workspaceId: input.workspaceId, channelId: input.channelId };
    const result = await tx.outboundResult.findFirst({ where: { ...scope, id: input.resultId, outcome: 'accepted', attempt: { token: input.token } },
      include: { attempt: { include: { intent: true } } } });
    if (!result) throw new Error('Missing scoped dispatch mapping proof');
    if (result.attempt.intent.state === 'review') return 'response_mapping_requires_review';
    const context = result.attempt.source as unknown as TrustedMessagingContext;
    if (context.workspaceId !== input.workspaceId || context.channelId !== input.channelId) throw new Error('Invalid dispatch mapping source');
    const proof = await collectOutboundProofSetInTransaction(tx, input);
    if (proof.kind === 'review') return 'contradictory_dispatch_proof_set';
    if (proof.kind !== 'complete') return 'incomplete_dispatch_proof_set';
    if (!proof.addressMappings.length) return;
    const receiptTuple = ['local_dispatch_mapping', result.attempt.token, proof.proofSet.resultIds, proof.proofSet.lookupObservationIds];
    const bucket = await tx.canonicalObservation.findMany({ where: { ...scope, receiptHash: digest(receiptTuple) } });
    const previous = bucket.find(row => equal(row.receiptTuple, receiptTuple));
    const observation = previous ?? await tx.canonicalObservation.create({ data: { ...scope,
      channelProvider: context.channelProvider === 'meta' ? 'meta_cloud' : 'evolution', provider: context.provider,
      connectionProvider: context.connectionId ? context.provider as 'evolution' | 'waha' : null, connectionId: context.connectionId,
      receiptHash: digest(receiptTuple), receiptTuple: json(receiptTuple), kind: 'local_dispatch_mapping', eventType: 'send_result',
      mode: context.mode, source: 'authenticated_dispatch_response', sessionName: context.sessionName, lifecycleGeneration: context.lifecycleGeneration,
      receivedAt: result.createdAt, sourceOrder: json({}), payload: json({ context, proofSet: proof.proofSet, addressMappings: proof.addressMappings }), state: 'certified'
    } });
    const reason = await mappings(tx, { context, addressMappings: proof.addressMappings }, observation.id);
    await tx.canonicalObservation.update({ where: { id: observation.id }, data: { state: reason ? 'held' : 'certified', reason: reason ?? null } });
    return reason;
  }
  /** WAHA's own answer to "which phone is this LID" (GET /lids/{lid}), recorded as its own certified observation and
   * applied like any accepted mapping: the LID and phone addresses become one family, so the chat they name is one
   * chat; when each already had its conversation, the chat goes to review for the phone-number default to decide. */
  async function applyLidLookupMappingInTransaction(tx: Tx, context: TrustedMessagingContext, input: { lid: string; pn: string }) {
    if (context.provider !== 'waha' || !context.connectionId) throw new Error('LID lookups come from an authenticated WAHA connection');
    const channelProvider = await lockAndScope(tx, context), scope = scopeOf(context);
    const lid = normalizeChatAddress(input.lid), pn = normalizeChatAddress(input.pn);
    if (!lid?.endsWith('@lid') || !pn?.endsWith('@s.whatsapp.net')) throw new Error('Invalid LID lookup');
    const receiptTuple = ['waha_lid_lookup', context.connectionId, context.sessionName, lid, pn];
    const bucket = await tx.canonicalObservation.findMany({ where: { ...scope, receiptHash: digest(receiptTuple) } });
    const previous = bucket.find(row => equal(row.receiptTuple, receiptTuple));
    if (previous) return { reason: previous.reason ?? null, chatId: (await chat(tx, scope, await address(tx, scope, pn), false)).id };
    const addressMappings = (['chat', 'sender'] as const).map(role => ({ role, lid, pn, source: 'waha.lid_lookup' as const }));
    const observation = await tx.canonicalObservation.create({ data: { ...scope, channelProvider, provider: 'waha', connectionProvider: 'waha', connectionId: context.connectionId,
      receiptHash: digest(receiptTuple), receiptTuple: json(receiptTuple), kind: 'lid_lookup_mapping', eventType: 'lid_lookup', mode: context.mode,
      source: 'waha.lid_lookup', sessionName: context.sessionName, lifecycleGeneration: context.lifecycleGeneration, receivedAt: new Date(context.observedAt),
      sourceOrder: json({}), payload: json({ context, addressMappings }), state: 'certified' } });
    const reason = await mappings(tx, { context, addressMappings }, observation.id);
    if (reason) await tx.canonicalObservation.update({ where: { id: observation.id }, data: { state: 'held', reason } });
    return { reason: reason ?? null, chatId: (await chat(tx, scope, await address(tx, scope, pn), false)).id };
  }
  async function nativeAlias(tx: Tx, event: NormalizedMessagingEvent, key: WhatsAppMessageKey, channelProvider: 'evolution' | 'meta_cloud') {
    const c = event.context, scope = scopeOf(c);
    const fullTuple = [key.identityFormat, c.provider, c.connectionId, c.sessionName, key.nativeId, key.rawId,
      key.nativeChatAddress, key.nativeSenderParticipant, key.chatAddress, key.direction, key.senderParticipant];
    const tupleHash = digest(fullTuple);
    const bucket = await tx.canonicalNativeAlias.findMany({ where: { ...scope, tupleHash } });
    const existing = bucket.find(a => equal(a.fullTuple, fullTuple));
    if (existing) return existing;
    return tx.canonicalNativeAlias.create({ data: { ...scope, channelProvider, provider: c.provider,
      connectionProvider: c.connectionId ? c.provider as 'evolution' | 'waha' : null, connectionId: c.connectionId, lookupHash: digest(nativeLookupTuple(c, key)), tupleHash, fullTuple: json(fullTuple) } });
  }
  function complete(key: WhatsAppMessageKey) {
    return !!normalizeChatAddress(key.chatAddress) && !!key.direction
      && !!(key.identityFormat === 'provider_native' ? key.nativeId : key.rawId)
      && (key.chatAddress!.endsWith('@g.us') ? !!normalizeChatAddress(key.senderParticipant) && !key.senderParticipant!.endsWith('@g.us') : key.senderParticipant === '');
  }
  async function persistedGroupSenderMatches(tx: Tx, scope: Scope, senderAddressId: string,
    metadata: Prisma.JsonValue, legacyAliases: CanonicalNativeAlias[]) {
    // Both the live metadata and the backfilled snapshot are evidence. Neither may
    // silently override the other when the UUID is adopted into a canonical key.
    const knownSenders = [record(record(metadata).groupSender).jid,
      ...legacyAliases.map(alias => record(record(alias.fullTuple).groupSender).jid)];
    const g = await graph(tx, scope);
    for (const known of knownSenders) {
      // Incomplete history can still use the caller's explicit exact-lookup recovery.
      if (known === undefined || known === null || known === '') continue;
      const normalized = normalizeChatAddress(known);
      if (!normalized || normalized.endsWith('@g.us')) return false;
      const alias = await tx.canonicalAddressAlias.findUnique({ where: {
        workspaceId_channelId_address: { ...scope, address: normalized }
      } });
      // Normal PN variants share an address. PN/LID roots share an identity only
      // after accepted explicit mapping evidence; never infer a link from digits.
      if (!alias || g.root(alias.addressId) !== g.root(senderAddressId)) return false;
    }
    return true;
  }
  async function resolveActionTarget(tx: Tx, event: ActionEvent) {
    const scope = scopeOf(event.context), key = event.target;
    if (!complete(key)) {
      const domainlessAck = event.context.provider === 'evolution' && event.kind === 'receipt'
        && event.providerEventType === 'messages.update' && isDomainlessEvolutionTarget(key);
      if (!key.nativeId || (event.context.provider !== 'waha' && !domainlessAck)) return { reason: 'incomplete_target_identity' };
      const prefix = nativeLookupTuple(event.context, key);
      const aliases = await tx.canonicalNativeAlias.findMany({ where: { ...scope, lookupHash: digest(prefix), state: 'resolved', identityId: { not: null } }, ...(domainlessAck ? { take: 101 } : {}) });
      if (domainlessAck && aliases.length > 100) return { reason: 'multiple_message_identities' };
      const proven = new Set<string>();
      if (domainlessAck) for (const alias of aliases) {
        // The existing scope/identity/state/kind index plus LIMIT 1 avoids loading
        // a history of duplicate observations to prove one exact native alias.
        const evidence = await tx.canonicalObservation.findFirst({ where: { ...scope,
          identityId: alias.identityId!, aliasId: alias.id, kind: 'message', provider: 'evolution', connectionId: event.context.connectionId,
          sessionName: event.context.sessionName, lifecycleGeneration: event.context.lifecycleGeneration, state: 'resolved' }, select: { id: true } });
        if (evidence) proven.add(alias.id);
      }
      const matched = aliases.filter(alias => {
        const t = alias.fullTuple;
        if (!Array.isArray(t) || !equal(t.slice(1, 5), prefix) || t[0] !== key.identityFormat) return false;
        if (domainlessAck) {
          if (!proven.has(alias.id)) return false;
          // Compare original address digits only with a demonstrated individual JID
          // on this exact provider/connection/session. Never invent its lost namespace.
          const nativeChat = typeof t[6] === 'string' ? /^(\d+)(?::\d+)?@(lid|c\.us|s\.whatsapp\.net)$/.exec(t[6]) : null;
          return !!nativeChat && nativeChat[1] === key.nativeChatAddress && t[5] === key.rawId
            && t[9] === 'outbound' && t[10] === '' && !!normalizeChatAddress(t[8]) && !String(t[8]).endsWith('@g.us');
        }
        const known = [key.rawId, key.nativeChatAddress, key.nativeSenderParticipant, key.chatAddress, key.direction, key.senderParticipant];
        return known.every((value, index) => value === null || value === t[index + 5]);
      });
      const ids = [...new Set(matched.map(alias => alias.identityId!))];
      if (ids.length !== 1) return { reason: ids.length ? 'multiple_message_identities' : 'incomplete_target_identity' };
      const identity = await tx.canonicalMessageIdentity.findUniqueOrThrow({ where: { id: ids[0]! }, include: { chat: true } });
      const g = await graph(tx, scope);
      const canonicalChat = await chat(tx, scope, g.root(identity.chat.addressId), false);
      if (canonicalChat.state !== 'active' || !canonicalChat.operationConversationId) return { reason: 'multiple_conversation_authorities' };
      const involved = [g.root(identity.chat.addressId), ...(identity.senderAddressId ? [g.root(identity.senderAddressId)] : [])];
      if (await tx.canonicalAddress.count({ where: { ...scope, id: { in: involved }, state: 'review' } })) return { reason: 'address_mapping_conflict' };
      if (identity.state !== 'active') return { reason: 'identity_requires_review' };
      return { identity };
    }
    const chatAddress = await address(tx, scope, key.chatAddress!);
    const sender = key.chatAddress!.endsWith('@g.us') ? await address(tx, scope, key.senderParticipant!) : null;
    if (await tx.canonicalAddress.count({ where: { ...scope, id: { in: [chatAddress, ...(sender ? [sender] : [])] }, state: 'review' } })) return { reason: 'address_mapping_conflict' };
    const canonicalChat = await chat(tx, scope, chatAddress, false);
    if (canonicalChat.state !== 'active' || !canonicalChat.operationConversationId) return { reason: canonicalChat.state === 'review' ? 'multiple_conversation_authorities' : 'target_missing' };
    const fullTuple = tuple(scope, canonicalChat.id, key, sender, event.context.provider);
    const candidates = await tx.canonicalMessageIdentity.findMany({ where: { ...scope, tupleHash: digest(fullTuple) } });
    const matches = candidates.filter(row => equal(row.fullTuple, fullTuple));
    if (matches.length !== 1) return { reason: matches.length ? 'multiple_message_identities' : 'target_missing' };
    if (matches[0]!.state !== 'active') return { reason: 'identity_requires_review' };
    return { identity: matches[0]! };
  }
  /** Indexed candidate buckets are always intersected with complete target fields.
   * JSON predicates let recovery count an exact frontier without loading an unbounded
   * set of payloads. Incomplete targets require an already demonstrated native alias. */
  async function pendingTargetWhere(tx: Tx, identity: CanonicalMessageIdentity): Promise<Prisma.CanonicalActionWhereInput> {
    const scope = { workspaceId: identity.workspaceId, channelId: identity.channelId }, g = await graph(tx, scope);
    const origin = await tx.canonicalChat.findUniqueOrThrow({ where: { id: identity.chatId } });
    const addresses = await tx.canonicalAddressAlias.findMany({ where: { ...scope, addressId: { in: g.family(origin.addressId) } } });
    const senders = identity.senderAddressId ? await tx.canonicalAddressAlias.findMany({ where: { ...scope, addressId: { in: g.family(identity.senderAddressId) } } }) : [];
    const field = (name: string, value: Prisma.JsonValue): Prisma.CanonicalActionWhereInput => ({ target: { path: [name], equals: value === null ? Prisma.JsonNull : value } });
    const canonical: Prisma.CanonicalActionWhereInput = { targetHash: digest([identity.identityFormat, identity.providerScope, identity.rawId]), AND: [
      field('identityFormat', identity.identityFormat), field(identity.identityFormat === 'provider_native' ? 'nativeId' : 'rawId', identity.rawId),
      field('direction', identity.direction), { OR: addresses.map(a => field('chatAddress', a.address)) },
      identity.senderAddressId ? { OR: senders.map(a => field('senderParticipant', a.address)) } : field('senderParticipant', ''),
      ...(identity.identityFormat === 'provider_native' ? [{ observation: { provider: identity.providerScope } }] : [])
    ] };
    const aliases = await tx.canonicalNativeAlias.findMany({ where: { ...scope, identityId: identity.id, state: 'resolved', provider: { in: ['waha', 'evolution'] } } });
    const native: Prisma.CanonicalActionWhereInput[] = [];
    for (const alias of aliases) {
      const t = alias.fullTuple;
      if (!Array.isArray(t) || t.length !== 11 || typeof t[3] !== 'string') continue; // legacy objects are never authority
      if (alias.provider === 'evolution') {
        const nativeChat = typeof t[6] === 'string' ? /^(\d+)(?::\d+)?@(lid|c\.us|s\.whatsapp\.net)$/.exec(t[6]) : null;
        if (!nativeChat || t[0] !== 'whatsapp_stanza' || t[4] !== t[5] || t[9] !== 'outbound' || t[10] !== '') continue;
        // Exact indexed bucket only. The reducer rechecks current lifecycle,
        // full alias proof and ambiguity before applying an ACK that arrived first.
        native.push({ kind: 'receipt', nativeTargetHash: digest(t.slice(1, 5)), observation: {
          provider: 'evolution', eventType: 'messages.update', connectionId: alias.connectionId, sessionName: t[3] }, AND: [
          field('identityFormat', t[0]!), field('nativeId', t[4]!), field('rawId', t[5]!),
          field('nativeChatAddress', nativeChat[1]!), field('chatAddress', null), field('direction', 'outbound'), field('senderParticipant', null)
        ] });
        continue;
      }
      native.push({ nativeTargetHash: digest(t.slice(1, 5)), observation: { provider: 'waha', connectionId: alias.connectionId, sessionName: t[3] }, AND: [
        field('identityFormat', t[0]!), field('nativeId', t[4]!),
        ...['rawId', 'nativeChatAddress', 'nativeSenderParticipant', 'chatAddress', 'direction', 'senderParticipant'].map((name, index) => ({ OR: [field(name, null), field(name, t[index + 5]!)] }))
      ] });
    }
    return { ...scope, OR: [canonical, ...native] };
  }
  async function revisionTuple(tx: Tx, event: ActionEvent, identity: CanonicalMessageIdentity, key: WhatsAppMessageKey) {
    if (!complete(key)) return null;
    const scope = scopeOf(event.context), g = await graph(tx, scope);
    const canonicalChat = await tx.canonicalChat.findUniqueOrThrow({ where: { id: identity.chatId } });
    const chatAddress = await address(tx, scope, key.chatAddress!);
    const sender = key.senderParticipant ? await address(tx, scope, key.senderParticipant) : null;
    if (g.root(canonicalChat.addressId) !== (await graph(tx, scope)).root(chatAddress) || key.direction !== identity.direction
      || (identity.senderAddressId ? !sender || (await graph(tx, scope)).root(sender) !== g.root(identity.senderAddressId) : sender !== null)) return null;
    const rootChat = await chat(tx, scope, g.root(canonicalChat.addressId), false);
    return tuple(scope, rootChat.id, key, sender ? (await graph(tx, scope)).root(sender) : null, event.context.provider);
  }
  async function sameRevision(tx: Tx, identity: CanonicalMessageIdentity, event: MessageEvent) {
    if (equal(identity.currentRevision, event.currentRevision)) return true;
    if (!identity.currentRevision || !event.currentRevision) return false;
    const probe: ActionEvent = { ...event, kind: 'revoke', target: event.key, action: event.key };
    const stored = await revisionTuple(tx, probe, identity, identity.currentRevision as unknown as WhatsAppMessageKey);
    const incoming = await revisionTuple(tx, probe, identity, event.currentRevision);
    return stored !== null && incoming !== null && equal(stored, incoming);
  }
  const { reduceAction, recoverForMessage, unfinishedContent, reconcileRevisionInTransaction, reconcileSnapshotInTransaction, reconciliationFrontierInTransaction, recoverPendingInTransaction } = createCanonicalReducers({
    digest, lockAndScope, resolveActionTarget, revisionTuple, address, graph, pendingTargetWhere
  });
  async function persistObservationInTransaction(tx: Tx, event: NormalizedMessagingEvent, options: CanonicalStoreOptions, replay?: { observation: CanonicalObservation; staleFact: boolean; known: boolean }): Promise<CanonicalStoreResult> {
    // Attribution is auxiliary receipt metadata, not a canonical message fact.
    // Keep it in the private normalized receipt and caller's event for capture,
    // but out of new canonical payloads so older rollback normalizers agree too.
    if (event.kind === 'message') {
      const { ctwa: _ctwa, ...canonicalEvent } = event;
      event = canonicalEvent;
    }
    event = wellFormedPresentation(event);
    const c = event.context, scope = scopeOf(c);
    if (c.provider === 'meta_official' && (event.addressMappings.length || (event.kind !== 'control' && (event.kind === 'message' ? event.key : event.target).identityFormat !== 'provider_native'))) throw new Error('Official Meta requires its own native namespace');
    if (!event.providerEventId && !options.receiptKey) throw new Error('Stable ingress receiptKey required');
    const channelProvider = replay?.staleFact ? (await enterCanonicalWorkspaceTransaction(tx, c.workspaceId), c.channelProvider === 'meta' ? 'meta_cloud' as const : 'evolution' as const) : await lockAndScope(tx, c);
    const receiptTuple = [c.provider, c.connectionId, c.sessionName, event.providerEventType,
      event.providerEventId ? 'provider_event_id' : 'ingress', event.providerEventId ?? options.receiptKey];
    const receiptHash = digest(receiptTuple);
    const receipts = await tx.canonicalObservation.findMany({ where: { ...scope, receiptHash } });
    const sameReceipts = receipts.filter(r => equal(r.receiptTuple, receiptTuple));
    // Context timing/mode is delivery provenance, never a reason to replay created.
    // Quote/reaction are presentation added later; a redelivery normalized before they existed is still the same fact.
    const wahaHistoryReceipt = c.provider === 'waha' && event.kind === 'message' && !event.providerEventId
      && ['history', 'recovered_live'].includes(c.mode);
    const historyAnchor = wahaHistoryReceipt ? sameReceipts.reduce<CanonicalObservation | undefined>((anchor, row) =>
      row.identityId && row.aliasId && (!anchor || row.receivedAt < anchor.receivedAt) ? row : anchor, undefined) : undefined;
    const sameHistoryTimestamp = (a: unknown, b: unknown) => typeof a === 'number' && typeof b === 'number'
      && Number.isSafeInteger(a) && Number.isSafeInteger(b) && a % 1000 === 0 && b % 1000 === 0 && Math.abs(a - b) <= 2000;
    const envelope = (value: unknown) => {
      const { context: ignored, ctwa: auxiliaryCtwa, ...data } = record(value);
      // A contact's current display name can change between historical reads,
      // including after a reconnect. It is not part of the WhatsApp message fact.
      if (wahaHistoryReceipt) delete data.pushName;
      const { quoted: q, reaction: r, ...content } = record(data.content);
      return data.content === undefined ? data : { ...data, content };
    };
    const sameEnvelope = (left: unknown, right: unknown) => {
      const a = envelope(left), b = envelope(right);
      if (!wahaHistoryReceipt) return equal(a, b);
      const aOrder = record(a.order), bOrder = record(b.order), anchorOrder = record(record(historyAnchor?.payload).order);
      // GOWS history can return the exact same message a second or two earlier or later.
      // Compare against the original receipt as well to prevent accumulating drift across retries.
      if (sameHistoryTimestamp(aOrder.timestampMs, bOrder.timestampMs)
        && sameHistoryTimestamp(anchorOrder.timestampMs, bOrder.timestampMs)) {
        b.order = { ...bOrder, timestampMs: aOrder.timestampMs };
      }
      return sameWahaHistoryFact(a, b);
    };
    const factWithoutMappings = (value: unknown) => { const { addressMappings: ignored, ...fact } = envelope(value); return fact; };
    const matchesTemplateSnapshot = (saved: Message | null, revision: unknown) => {
      const proof = options.wahaTemplateSnapshot, metadata = record(saved?.metadata);
      return event.kind === 'message' && c.provider === 'waha' && ['history', 'recovered_live'].includes(c.mode)
        && typeof proof?.nativeId === 'string' && proof.nativeId === event.key.nativeId && event.content.type === 'text'
        && event.currentRevision === null && revision === null && saved?.type === 'template' && typeof saved.body === 'string'
        && saved.body === proof.body && !metadata.editedAt && !metadata.deletedAt;
    };
    let preservedTemplateMessageId: string | null = null;
    if (event.kind === 'message' && c.provider === 'waha' && ['history', 'recovered_live'].includes(c.mode)
      && options.wahaTemplateSnapshot?.nativeId === event.key.nativeId && event.content.type === 'text' && event.currentRevision === null) {
      const identityId = sameReceipts.find(r => r.identityId)?.identityId;
      const identity = identityId ? await tx.canonicalMessageIdentity.findFirst({ where: { ...scope, id: identityId } }) : null;
      const saved = identity ? await tx.message.findUnique({ where: { id: identity.messageId } }) : null;
      if (saved && matchesTemplateSnapshot(saved, identity?.currentRevision)) preservedTemplateMessageId = saved.id;
    }
    // History can acquire a verified LID proof after its first read. That proof is
    // not a new message/content revision. Only this exact history receipt, same
    // physical generation and otherwise identical facts qualify for enrichment.
    const mappingRefresh = c.provider === 'waha' && event.kind === 'message' && !event.providerEventId
      && ['history', 'recovered_live'].includes(c.mode) && sameReceipts.length > 0
      && sameReceipts.every(r => r.kind === 'message' && ['history', 'recovered_live'].includes(r.mode)
        && r.lifecycleGeneration === c.lifecycleGeneration && (r.state === 'resolved' || r.reason === 'receipt_key_conflict'
          || (preservedTemplateMessageId !== null && r.reason === 'revision_reconciliation_required'))
        && equal(factWithoutMappings(r.payload), factWithoutMappings(event)))
      && sameReceipts.some(r => r.reason === 'receipt_key_conflict' || (preservedTemplateMessageId !== null && r.reason === 'revision_reconciliation_required')
        || !equal(record(r.payload).addressMappings, event.addressMappings));
    const previous = sameReceipts.find(r => sameEnvelope(r.payload, event)) ?? (mappingRefresh ? sameReceipts[0] : undefined);
    // Earlier workers persisted display-name/float-roundtrip false conflicts. All actual facts,
    // including the exact key and address proofs, must agree before replaying
    // their existing identity under the current trusted source. Unlike new LID
    // enrichment, an unchanged proof needs no generation-specific replacement.
    const presentationRefresh = wahaHistoryReceipt && sameReceipts.length > 0
      && sameReceipts.some(r => r.reason === 'receipt_key_conflict')
      && sameReceipts.every(r => r.kind === 'message' && ['history', 'recovered_live'].includes(r.mode)
        && (r.state === 'resolved' || r.reason === 'receipt_key_conflict')
        && sameEnvelope(r.payload, event));
    const receiptConflict = sameReceipts.length > 0 && !previous;
    const result: CanonicalStoreResult = { outcome: 'held', observationId: '', messageId: null, conversationId: null, chatId: null, identityId: null,
      allowOperationalEffects: false, reconciliationReasons: [], changes: [] };
    if ((mappingRefresh || presentationRefresh) && !replay && event.kind === 'message') {
      const anchor = historyAnchor ?? sameReceipts.find(r => r.identityId !== null) ?? previous!;
      const proofs = [...sameReceipts.flatMap(r => (r.payload as unknown as MessageEvent).addressMappings), ...event.addressMappings];
      // Validate the UNION: replacing a phone proof with a contradictory one must
      // keep the address family in review, rather than erasing the earlier proof.
      const conflict = await mappings(tx, { context: c, addressMappings: proofs }, anchor.id);
      if (conflict) {
        await tx.canonicalObservation.update({ where: { id: anchor.id }, data: { state: 'held', reason: conflict } });
        return { ...result, observationId: anchor.id, reconciliationReasons: [conflict] };
      }
      // The fresh source proved the same fact. Preserve the exact saved location
      // on replay so roundtrip noise cannot become a presentation revision.
      const anchoredLocation = record(record(anchor.payload).content).location;
      const anchoredOrder = record(anchor.payload).order;
      const replayEvent = presentationRefresh ? { ...event,
        ...(anchoredLocation && event.content.location ? { content: { ...event.content, location: anchoredLocation as MessageEvent['content']['location'] } } : {}),
        ...(anchoredOrder ? { order: anchoredOrder as MessageEvent['order'] } : {})
      } : event;
      const repaired = await persistObservationInTransaction(tx, replayEvent, options, { observation: anchor, staleFact: false, known: true });
      if (repaired.outcome === 'held' || !repaired.identityId) return repaired;
      for (const old of sameReceipts.filter(r => r.reason === 'receipt_key_conflict' || (preservedTemplateMessageId !== null && r.reason === 'revision_reconciliation_required'))) {
        await tx.canonicalObservation.update({ where: { id: old.id }, data: { state: 'resolved', reason: null, identityId: repaired.identityId,
          resolutionEvidence: json({ kind: preservedTemplateMessageId ? 'verified_template_presentation_preserved' : presentationRefresh ? 'verified_history_presentation_refresh' : 'verified_address_mapping_enrichment', previousEvidence: old.resolutionEvidence,
            ...(preservedTemplateMessageId ? { nativeTemplateSnapshot: { nativeId: options.wahaTemplateSnapshot!.nativeId, digest: sha(stable(options.wahaTemplateSnapshot)) } } : {}),
            addressMappings: proofs, verifiedBy: c }) } });
      }
      const identity = await tx.canonicalMessageIdentity.findUniqueOrThrow({ where: { id: repaired.identityId } });
      if (identity.contentState === 'pending_reconciliation' && !await unfinishedContent(tx, identity)) {
        const message = await tx.message.findUniqueOrThrow({ where: { id: identity.messageId }, select: { metadata: true } });
        await tx.canonicalMessageIdentity.update({ where: { id: identity.id }, data: { contentState: record(message.metadata).deletedAt ? 'deleted' : 'ready' } });
      }
      repaired.allowOperationalEffects = false;
      repaired.changes.push(presentationRefresh ? 'verified_history_presentation_refreshed' : 'verified_address_mapping_enriched');
      return repaired;
    }
    if (previous && !replay) {
      if (wahaHistoryReceipt && previous.identityId && previous.reason === 'content_reconciliation_required') {
        return persistObservationInTransaction(tx, event, options, { observation: previous, staleFact: false, known: true });
      }
      result.observationId = previous.id;
      if (previous.identityId) {
        const identity = await tx.canonicalMessageIdentity.findUniqueOrThrow({ where: { id: previous.identityId } });
        Object.assign(result, { identityId: identity.id, messageId: identity.messageId, conversationId: identity.conversationId, chatId: identity.chatId });
      }
      result.outcome = previous.state === 'held' ? 'held' : 'duplicate';
      if (previous.reason) result.reconciliationReasons.push(previous.reason);
      if (event.kind !== 'message' && event.kind !== 'control' && previous.reason !== 'receipt_key_conflict') return reduceAction(tx, event, previous.id);
      return result;
    }
    const observation = replay?.observation ?? await tx.canonicalObservation.create({ data: { ...scope, channelProvider, provider: c.provider,
      connectionProvider: c.connectionId ? c.provider as 'evolution' | 'waha' : null, connectionId: c.connectionId,
      receiptHash, receiptTuple: json(receiptTuple), providerEventId: event.providerEventId,
      kind: event.kind, eventType: event.providerEventType, mode: c.mode,
      source: event.kind === 'message' ? event.source : null, sessionName: c.sessionName, lifecycleGeneration: c.lifecycleGeneration,
      receivedAt: new Date(c.observedAt), sourceOrder: json('order' in event ? event.order : {}),
      currentRevision: event.kind === 'message' && event.currentRevision ? json(event.currentRevision) : Prisma.DbNull,
      payload: json(event), state: 'held' } });
    result.observationId = observation.id;
    async function hold(reason: string) {
      result.outcome = 'held'; result.allowOperationalEffects = false; result.reconciliationReasons.push(reason);
      await tx.canonicalObservation.update({ where: { id: observation.id }, data: { state: 'held', reason } });
      return result;
    }
    if (receiptConflict) {
      await tx.canonicalObservation.updateMany({ where: { id: { in: sameReceipts.map(r => r.id) } }, data: { state: 'held', reason: 'receipt_key_conflict' } });
      await tx.canonicalMessageIdentity.updateMany({ where: { id: { in: sameReceipts.flatMap(row => row.identityId ? [row.identityId] : []) }, contentState: { not: 'deleted' } }, data: { contentState: 'pending_reconciliation' } });
      return hold('receipt_key_conflict');
    }
    const mappingConflict = await mappings(tx, event, observation.id);
    if (mappingConflict) return hold(mappingConflict);
    if (event.kind === 'control') return hold('control_requires_ingress');
    const key = event.kind === 'message' ? event.key : event.target;
    const alias = await nativeAlias(tx, event, key, channelProvider);
    await tx.canonicalObservation.update({ where: { id: observation.id }, data: { aliasId: alias.id } });
    if (event.kind !== 'message') return reduceAction(tx, event, observation.id);
    if (!complete(key)) return hold('incomplete_message_identity');
    const chatAddress = await address(tx, scope, key.chatAddress!);
    const sender = key.chatAddress!.endsWith('@g.us') ? await address(tx, scope, key.senderParticipant!) : null;
    if (await tx.canonicalAddress.count({ where: { ...scope, id: { in: [chatAddress, ...(sender ? [sender] : [])] }, state: 'review' } })) return hold('address_mapping_conflict');
    let canonicalChat = await chat(tx, scope, chatAddress, false);
    result.chatId = canonicalChat.id;
    const fullTuple = tuple(scope, canonicalChat.id, key, sender, c.provider), tupleHash = digest(fullTuple);
    const bucket = await tx.canonicalMessageIdentity.findMany({ where: { ...scope, tupleHash } });
    const matches = bucket.filter(i => equal(i.fullTuple, fullTuple));
    if (matches.length > 1) {
      result.conflictingMessageIds = matches.map(i => i.messageId);
      await tx.canonicalMessageIdentity.updateMany({ where: { id: { in: matches.map(i => i.id) } }, data: { state: 'review' } });
      await tx.canonicalNativeAlias.update({ where: { id: alias.id }, data: { state: 'review' } });
      return hold('multiple_message_identities');
    }
    if (canonicalChat.state === 'review') return hold('multiple_conversation_authorities');
    const classification = await outboundGate.inspectOutboundObservationInTransaction(tx, c, key);
    if (classification.kind === 'held') {
      await tx.canonicalObservation.update({ where: { id: observation.id }, data: { resolutionEvidence: json({ kind: 'outbound_dispatch_ambiguity', intentIds: classification.intentIds, chatId: classification.chatId }) } });
      return hold(classification.reason);
    }
    let identity: CanonicalMessageIdentity | undefined = classification.kind === 'known' ? classification.identity : matches[0];
    let preservedLiveObservationId: string | undefined;
    let adoptionAliases: CanonicalNativeAlias[] = [];
    if (alias.identityId && alias.identityId !== identity?.id) return hold('native_alias_identity_conflict');
    if (!identity) {
      // Before any new contact/history, respect demonstrated existing authorities.
      canonicalChat = await chat(tx, scope, chatAddress, true, key.chatAddress!.endsWith('@g.us') || key.direction === 'outbound' ? null : event.pushName, c.mode === 'history');
      result.conversationId = canonicalChat.operationConversationId;
      if (!result.conversationId) return hold('missing_conversation_authority');
      let messageId: string;
      let adoption = options.adoption;
      if (!adoption) {
        const nativeIds = [...new Set([key.nativeId, key.rawId].filter((id): id is string => id !== null))];
        const legacy = await tx.message.findFirst({ where: { workspaceId: c.workspaceId, conversationId: result.conversationId,
          direction: key.direction!, providerMessageId: { in: nativeIds } } });
        // A message Talk sent through the outbound router is proven by its own journal: the provider accepted that
        // exact id on this channel. Its echo adopts the Talk message (receipts then reach it) instead of waiting forever.
        const journaled = legacy?.providerMessageId && key.direction === 'outbound' ? await tx.outboundDispatch.findFirst({ where: {
          workspaceId: c.workspaceId, channelId: c.channelId, providerMessageId: legacy.providerMessageId, state: 'accepted' }, select: { id: true } }) : null;
        if (legacy && !journaled) return hold('legacy_identity_requires_adoption');
        if (legacy) adoption = { messageId: legacy.id, key, source: 'provider_exact_lookup' };
      }
      if (adoption) {
        if (adoption.source !== 'provider_exact_lookup' || !complete(adoption.key)) throw new Error('Incomplete adoption evidence');
        const adoptionChat = await address(tx, scope, adoption.key.chatAddress!);
        const adoptionSender = adoption.key.chatAddress!.endsWith('@g.us') ? await address(tx, scope, adoption.key.senderParticipant!) : null;
        const sameChat = (await graph(tx, scope)).root(adoptionChat) === (await graph(tx, scope)).root(chatAddress);
        if (!sameChat || !equal(tuple(scope, canonicalChat.id, adoption.key, adoptionSender, c.provider), fullTuple)) throw new Error('Invalid adoption identity scope');
        const legacy = await tx.message.findFirst({ where: { workspaceId: c.workspaceId, id: adoption.messageId, conversationId: result.conversationId, direction: key.direction! } });
        if (!legacy || (legacy.providerMessageId !== null && legacy.providerMessageId !== adoption.key.nativeId && legacy.providerMessageId !== adoption.key.rawId)) throw new Error('Invalid legacy adoption scope');
        if (!legacy.providerMessageId) return hold('legacy_native_identity_missing');
        if (c.provider === 'meta_official' && (legacy.providerMessageId !== key.nativeId || legacy.providerEventId !== `meta:${c.phoneNumberId}:${key.nativeId}` || adoption.key.nativeId !== key.nativeId)) return hold('official_meta_adoption_requires_exact_native');
        if (legacy.providerEventId?.startsWith('meta:') && c.provider !== 'meta_official') return hold('meta_bridge_correlation_required');
        if (key.identityFormat === 'provider_native' && c.provider !== 'evolution' && c.provider !== 'meta_official') return hold('provider_native_correlation_required');
        if (await tx.canonicalMessageIdentity.findUnique({ where: { messageId: legacy.id } })) return hold('legacy_message_already_bound');
        adoptionAliases = await tx.canonicalNativeAlias.findMany({ where: { ...scope,
          AND: [{ fullTuple: { path: ['origin'], equals: 'legacy' } }, { fullTuple: { path: ['messageId'], equals: legacy.id } }] } });
        if (sender && !await persistedGroupSenderMatches(tx, scope, sender, legacy.metadata, adoptionAliases)) {
          return hold('legacy_sender_identity_conflict');
        }
        messageId = legacy.id; result.outcome = 'enriched'; result.changes.push('legacy_message_adopted');
      } else {
        const message = await tx.message.create({ data: { workspaceId: c.workspaceId, conversationId: result.conversationId, direction: key.direction!,
          type: event.content.type, body: event.content.body, status: key.direction === 'inbound' ? 'delivered' : 'sent',
          ...newCanonicalMessagePresentation(event, options.presentation) } });
        messageId = message.id; result.outcome = 'created'; result.changes.push('message_created');
        result.allowOperationalEffects = !replay?.known && !replay?.staleFact && (c.mode === 'live' || (c.mode === 'recovered_live' && options.recoveredLiveEligible === true));
      }
      identity = await tx.canonicalMessageIdentity.create({ data: { ...scope, chatId: canonicalChat.id, senderAddressId: sender,
        conversationId: result.conversationId, messageId, identityFormat: key.identityFormat,
        providerScope: key.identityFormat === 'provider_native' ? c.provider : '', rawId: (key.identityFormat === 'provider_native' ? key.nativeId : key.rawId)!,
        direction: key.direction!, tupleHash, fullTuple: json(fullTuple), initialMode: c.mode,
        currentRevision: event.currentRevision ? json(event.currentRevision) : Prisma.DbNull } });
    } else {
      result.outcome = 'duplicate';
      const stored = await tx.message.findUniqueOrThrow({ where: { id: identity.messageId } });
      const metadata = record(stored.metadata);
      const local = await tx.outboundIntent.findUnique({ where: { messageId: identity.messageId } });
      const revisionMatches = await sameRevision(tx, identity, event);
      // GOWS renders native templates as text plus button/footer labels. The owned
      // snapshot confirms the exact native id and unchanged MAIN text; preserve all
      // authored template fields rather than replacing them with that lossy rendering.
      const templateEcho = matchesTemplateSnapshot(stored, identity.currentRevision);
      const localCaption = record(metadata.attachment).caption;
      const captionConflict = typeof localCaption === 'string' && typeof event.attachment.caption === 'string' && localCaption !== event.attachment.caption;
      const structuredConflict = local && mergeStructuredContent(metadata, event.content, equal).conflict;
      const textConflict = stored.type === 'text' && !event.content.contactCards && !event.content.location
        && stored.body !== null && event.content.body !== null && stored.body !== event.content.body;
      const localConflict = local && !templateEcho && (structuredConflict || captionConflict || stored.type !== event.content.type || textConflict);
      const enrichment = !local && !metadata.deletedAt && (!metadata.editedAt || identity.currentRevision !== null) && revisionMatches && stored.type === event.content.type
        ? enrichPresentation(stored, event, equal) : null;
      if (wahaHistoryReceipt && revisionMatches && stored.type === event.content.type && !metadata.deletedAt
        && (localConflict || enrichment?.conflict || replay?.observation.reason === 'content_reconciliation_required')) {
        const accepted = await tx.canonicalObservation.findMany({ where: { ...scope, identityId: identity.id, provider: 'waha',
          connectionId: c.connectionId, sessionName: c.sessionName, kind: 'message', mode: 'live', state: 'resolved' },
          orderBy: { receivedAt: 'asc' }, take: 20, select: { id: true, payload: true } });
        const incoming = wahaLiveMessageFact(event);
        preservedLiveObservationId = accepted.find(item => sameWahaHistoryFact(wahaLiveMessageFact(item.payload), incoming))?.id;
      }
      if (!preservedLiveObservationId && (localConflict || enrichment?.conflict)) {
        result.outcome = 'held'; result.reconciliationReasons.push('content_reconciliation_required');
        await tx.canonicalMessageIdentity.update({ where: { id: identity.id }, data: { contentState: 'pending_reconciliation' } });
      } else if (enrichment && !enrichment.conflict && Object.keys(enrichment.data).length) {
        await tx.message.update({ where: { id: stored.id }, data: enrichment.data });
        result.outcome = 'enriched'; result.changes.push('missing_fields_enriched');
      }
      if (local && !revisionMatches) {
        result.outcome = 'held'; result.reconciliationReasons.push('revision_reconciliation_required');
        await tx.canonicalMessageIdentity.update({ where: { id: identity.id }, data: { contentState: 'pending_reconciliation' } });
      }
      if (!local && !metadata.deletedAt && ((!revisionMatches && !(metadata.editedAt && event.currentRevision === null)) || (!metadata.editedAt && stored.type !== event.content.type && !templateEcho))) {
        result.outcome = 'held';
        result.reconciliationReasons.push('revision_reconciliation_required');
        await tx.canonicalMessageIdentity.update({ where: { id: identity.id }, data: { contentState: 'pending_reconciliation' } });
      }
    }
    Object.assign(result, { identityId: identity.id, messageId: identity.messageId, conversationId: identity.conversationId });
    if (result.changes.includes('legacy_message_adopted')) {
      for (const legacyAlias of adoptionAliases) {
        const provenance = record(legacyAlias.fullTuple);
        if (provenance.conversationId === identity.conversationId && provenance.direction === key.direction
          && (provenance.nativeId === key.nativeId || provenance.nativeId === key.rawId)) {
          await tx.canonicalNativeAlias.update({ where: { id: legacyAlias.id }, data: { identityId: identity.id, state: 'resolved' } });
        }
      }
    }
    await tx.canonicalNativeAlias.update({ where: { id: alias.id }, data: { identityId: identity.id, state: 'resolved' } });
    await tx.canonicalObservation.update({ where: { id: observation.id }, data: { identityId: identity.id, state: result.outcome === 'held' ? 'held' : 'resolved', reason: result.reconciliationReasons[0] ?? null } });
    await recoverForMessage(tx, event, result);
    if (preservedLiveObservationId && result.outcome !== 'held') {
      await tx.canonicalObservation.update({ where: { id: observation.id }, data: {
        resolutionEvidence: json({ kind: 'verified_waha_live_message', observationId: preservedLiveObservationId })
      } });
      if (identity.contentState === 'pending_reconciliation' && !await unfinishedContent(tx, identity)) {
        await tx.canonicalMessageIdentity.update({ where: { id: identity.id }, data: { contentState: 'ready' } });
      }
    }
    return result;
  }
  async function reprocessHeldMessageObservationInTransaction(tx: Tx, input: Scope & { observationId: string }): Promise<CanonicalStoreResult> {
    await enterCanonicalWorkspaceTransaction(tx, input.workspaceId);
    const observation = await tx.canonicalObservation.findFirst({ where: { workspaceId: input.workspaceId, channelId: input.channelId, id: input.observationId, kind: 'message' } });
    if (!observation) throw new Error('Missing scoped held message observation');
    const event = observation.payload as unknown as MessageEvent;
    const result: CanonicalStoreResult = { outcome: observation.state === 'held' ? 'held' : 'duplicate', observationId: observation.id, messageId: null, conversationId: null, chatId: null, identityId: observation.identityId, allowOperationalEffects: false, reconciliationReasons: observation.reason ? [observation.reason] : [], changes: [] };
    if (observation.identityId) { const identity = await tx.canonicalMessageIdentity.findUniqueOrThrow({ where: { id: observation.identityId } }); Object.assign(result, { messageId: identity.messageId, conversationId: identity.conversationId, chatId: identity.chatId }); }
    if (observation.state !== 'held' || observation.reason !== 'outbound_dispatch_ambiguity') return result;
    const classification = await outboundGate.inspectOutboundObservationInTransaction(tx, event.context, event.key);
    if (classification.kind === 'held') return result;
    const proof = record(observation.resolutionEvidence), intentIds = proof.intentIds;
    if (proof.kind !== 'outbound_dispatch_ambiguity' || !Array.isArray(intentIds) || !intentIds.length || intentIds.some(id => typeof id !== 'string')) return result;
    const resolutions = [];
    for (const id of intentIds as string[]) {
      const intent = await tx.outboundIntent.findFirst({ where: { workspaceId: input.workspaceId, channelId: input.channelId, id } });
      if (!intent || !['bound', 'definitively_rejected'].includes(intent.state)) return result;
      const binding = await tx.outboundBinding.findFirst({ where: { workspaceId: input.workspaceId, channelId: input.channelId, intentId: id } });
      const rejection = await tx.outboundResult.findFirst({ where: { workspaceId: input.workspaceId, channelId: input.channelId, attempt: { intentId: id }, outcome: 'definitively_rejected' } });
      if (intent.state === 'bound' ? !binding : !rejection) return result;
      resolutions.push({ intentId: id, bindingId: binding?.id ?? null, resultId: rejection?.id ?? null });
    }
    // Exact proven matches may conserve old facts without current operational authority.
    // Unmatched operator facts require the original source still be current.
    let staleFact = false;
    try { await lockAndScope(tx, event.context); } catch (error) { if (!(error instanceof StaleMessagingSourceError)) throw error; if (classification.kind !== 'known') return result; staleFact = true; }
    await tx.canonicalObservation.update({ where: { id: observation.id }, data: { resolutionEvidence: json({ ...proof, resolution: { kind: 'persisted_dispatch_settlement', resolutions } }) } });
    return persistObservationInTransaction(tx, event, { receiptKey: String(Array.isArray(observation.receiptTuple) ? observation.receiptTuple.at(-1) : '') }, { observation, staleFact, known: classification.kind === 'known' });
  }
  /** Holds a later fact resolves: the echo of a Talk send (its outbound journal proves it, see legacy adoption) and a
   * receipt whose message has since arrived or been adopted. Replays the SAME observation, never a new one: a second
   * observation of the same receipt would be a receipt-key conflict. Returns null when this observation is not one. */
  async function replayResolvableHeldInTransaction(tx: Tx, input: Scope & { observationId: string }): Promise<CanonicalStoreResult | null> {
    await enterCanonicalWorkspaceTransaction(tx, input.workspaceId);
    const observation = await tx.canonicalObservation.findFirst({ where: { workspaceId: input.workspaceId, channelId: input.channelId, id: input.observationId } });
    if (!observation || observation.state !== 'held' || !REPLAYABLE_HOLDS.includes(observation.reason ?? '')) return null;
    const event = observation.payload as unknown as NormalizedMessagingEvent;
    let staleFact = false;
    try { await lockAndScope(tx, event.context); } catch (error) { if (!(error instanceof StaleMessagingSourceError)) throw error; staleFact = true; }
    return persistObservationInTransaction(tx, event, { receiptKey: String(Array.isArray(observation.receiptTuple) ? observation.receiptTuple.at(-1) : '') }, { observation, staleFact, known: false });
  }
  const AMBIGUOUS_SEND_STATES = ['dispatching', 'accepted_unbound', 'uncertain', 'review'];
  /** Explicit, audited choice of the one existing conversation that operates a chat several conversations claim.
   * Nothing is moved or merged: UUIDs, settings and history stay where they are and the members remain readable
   * together. Refused while any send for the chat has an unknown outcome or an address mapping is disputed. */
  async function resolveAuthorityInTransaction(tx: Tx, input: Scope & { chatId: string; conversationId: string; resolvedBy: string }) {
    await enterCanonicalWorkspaceTransaction(tx, input.workspaceId);
    const scope = { workspaceId: input.workspaceId, channelId: input.channelId };
    await tx.$queryRaw`SELECT id FROM channels WHERE workspace_id=${scope.workspaceId} AND id=${scope.channelId}::uuid FOR UPDATE`;
    const target = await tx.canonicalChat.findFirst({ where: { ...scope, id: input.chatId } });
    if (!target) return { ok: false as const, reason: 'chat_not_found' };
    const { family, familyChats, ids, result } = await claimants(tx, scope, target.addressId);
    if (result.id !== target.id) return { ok: false as const, reason: 'chat_redirected' };
    if (ids.size < 2) return { ok: false as const, reason: 'no_competing_conversations' };
    if (!ids.has(input.conversationId)) return { ok: false as const, reason: 'conversation_not_a_member' };
    if (await tx.canonicalAddress.count({ where: { ...scope, id: { in: family }, state: 'review' } })) return { ok: false as const, reason: 'address_mapping_conflict' };
    if (await tx.outboundIntent.count({ where: { ...scope, chatId: { in: familyChats.map(c => c.id) }, state: { in: AMBIGUOUS_SEND_STATES } } })) return { ok: false as const, reason: 'send_outcome_unknown' };
    const memberConversationIds = [...ids].sort();
    await tx.canonicalChatAuthorityResolution.upsert({ where: { workspaceId_channelId_chatId: { ...scope, chatId: result.id } },
      create: { ...scope, chatId: result.id, conversationId: input.conversationId, memberConversationIds: json(memberConversationIds), resolvedBy: input.resolvedBy },
      update: { conversationId: input.conversationId, memberConversationIds: json(memberConversationIds), resolvedBy: input.resolvedBy, createdAt: new Date() } });
    const resolved = await chat(tx, scope, target.addressId, false);
    if (resolved.state !== 'active' || resolved.operationConversationId !== input.conversationId) throw new Error('Authority resolution did not take effect');
    return { ok: true as const, chatId: resolved.id, operationConversationId: input.conversationId, retiredConversationIds: memberConversationIds.filter(id => id !== input.conversationId) };
  }
  /** Message observations held only because the chat had no single operating conversation. They are applied now as
   * conserved history: the content is kept in order, but an old fact never triggers agents, automations or unread. */
  async function replayAuthorityHeldInTransaction(tx: Tx, input: Scope & { chatId: string }) {
    await enterCanonicalWorkspaceTransaction(tx, input.workspaceId);
    const held = await tx.canonicalObservation.findMany({ where: { workspaceId: input.workspaceId, channelId: input.channelId, kind: 'message', state: 'held',
      reason: { in: ['multiple_conversation_authorities', 'missing_conversation_authority'] } }, orderBy: { receivedAt: 'asc' } });
    const results: CanonicalStoreResult[] = [];
    for (const observation of held) {
      const event = observation.payload as unknown as MessageEvent;
      const options = { receiptKey: String(Array.isArray(observation.receiptTuple) ? observation.receiptTuple.at(-1) : '') };
      const outcome = await persistObservationInTransaction(tx, event, options, { observation, staleFact: true, known: false });
      if (outcome.chatId === input.chatId || outcome.outcome !== 'held') results.push(outcome);
    }
    return results;
  }
  async function persistInTransaction(tx: Tx, event: NormalizedMessagingEvent, options: CanonicalStoreOptions) { return persistObservationInTransaction(tx, event, options); }
  return { ...createCanonicalReads({ hash }), resolveProviderReferenceInTransaction, persistInTransaction, reconcileRevisionInTransaction, reconcileSnapshotInTransaction, reconciliationFrontierInTransaction, recoverPendingInTransaction,
    reprocessHeldMessageObservationInTransaction, replayResolvableHeldInTransaction, applyDispatchMappingsInTransaction, applyLidLookupMappingInTransaction, resolveAuthorityInTransaction, replayAuthorityHeldInTransaction,
    persist: (db: PrismaClient, event: NormalizedMessagingEvent, options: CanonicalStoreOptions) => db.$transaction(tx => persistInTransaction(tx, event, options), { isolationLevel: 'ReadCommitted' }) };
}
