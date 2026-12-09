import { createHash } from 'node:crypto';
import type { Channel, ChannelConnection, Prisma, PrismaClient } from '@prisma/client';
import type { ChannelDto, ChannelOperationResultDto, ChannelQrResultDto } from '@prymeira-talk/shared';
import type { EvolutionRuntime } from '../evolution/evolution-runtime.js';
import { WAHA_WEBHOOK_EVENTS, WahaClientError, type WahaClient, type WahaRuntime, type WahaSession } from '../waha/waha.client.js';
import { toChannelDto } from './channel-dto.js';
import { logicalChannelStatus, writerCandidates } from './outbound-routing.js';

/** Consecutive failed probes (15 s apart) before a connection is considered down. */
export const PROBE_FAILURE_THRESHOLD = 3;
const WAHA_QR_WAIT_MS = 15_000;
const WAHA_QR_POLL_MS = 1_000;

export class ConnectionServiceError extends Error {
  constructor(public code: string, message: string, public statusCode = 400) { super(message); this.name = 'ConnectionServiceError'; }
}
type Scope = { workspaceId: string; channelId: string };
type ConnectionScope = Scope & { connectionId: string };
export type ConnectionPrisma = Pick<PrismaClient, 'channel' | 'channelConnection' | '$transaction'>;
type ConnectionTransaction = Pick<Prisma.TransactionClient, 'channel' | 'channelConnection'>;
export type ConnectionLifecycle = { channel: Channel; connection: ChannelConnection };
function lifecycleInProgress(connection: ChannelConnection) { return connection.lifecycleGeneration % 2 === 1; }
type Options = { waha?: WahaRuntime; evolution?: EvolutionRuntime };

/** Hash the full tenant and channel IDs: truncated workspace slugs can collide. */
export function wahaSessionName(workspaceId: string, channelId: string) {
  return `talk-${createHash('sha256').update(JSON.stringify([workspaceId, channelId])).digest('hex').slice(0, 48)}`;
}
export function normalizeWhatsappPhone(value: string | null | undefined): string | null {
  if (!value || value.includes('@lid') || value.includes('@g.us')) return null;
  const phone = value.split('@')[0]!.split(':')[0]!.replace(/\D/g, '');
  return /^\d{8,15}$/.test(phone) ? phone : null;
}
/** Qualified WAHA engines: GOWS (Go/whatsmeow, no browser) and WPP (WhatsApp Web in Chrome). The WAHA container's
 * WHATSAPP_DEFAULT_ENGINE picks one; switching needs a new QR, and Talk reads both. */
const WAHA_ENGINES = new Set(['GOWS', 'WPP']);
/** WORKING alone is not proof: a session can stay WORKING while its engine never loaded WhatsApp (seen in production
 * when WPP's Chrome ran out of memory). Only the engine's own connected flag counts. */
export function wahaEngineReady(session: WahaSession) {
  if (session.engine?.engine === 'GOWS') return session.engine.gows?.connected === true;
  if (session.engine?.engine === 'WPP') return session.engine.state === 'CONNECTED';
  return false;
}
/** A connection that stopped receiving (three live messages the other connection saw and it did not) stays marked
 * until the health monitor sees it receive again; a probe that only proves the session is up never clears it. */
const RECEIVE_LOSS = 'RECEIVE_LOSS';
function assertWahaOwnership(session: WahaSession, record: ChannelConnection) {
  if (session.name !== record.sessionName || session.config?.metadata?.workspaceId !== record.workspaceId || session.config?.metadata?.channelId !== record.channelId) {
    throw new ConnectionServiceError('WAHA_SESSION_CONFLICT', 'Esta sessão WAHA não pertence a este canal.', 409);
  }
  if (!WAHA_ENGINES.has(session.engine?.engine ?? '') && !(session.status === 'STOPPED' && !session.engine?.engine)) {
    throw new ConnectionServiceError('WAHA_ENGINE_UNSUPPORTED', 'A sessão WAHA exige um engine qualificado (GOWS ou WPP).', 503);
  }
}

function assertWahaCanPair(session: WahaSession, connection: ChannelConnection) {
  assertWahaOwnership(session, connection);
  if (session.status === 'WORKING') throw new ConnectionServiceError('WAHA_ALREADY_LINKED', 'WAHA já está conectado. Atualize o status ou desconecte para gerar outro QR.', 409);
}

export function createChannelConnectionsService(prisma: ConnectionPrisma, options: Options = {}) {
  function wahaClient() {
    if (!options.waha?.enabled || !options.waha.client) throw new ConnectionServiceError('WAHA_DISABLED', 'WAHA ainda não foi habilitado após qualificação.', 503);
    return options.waha.client;
  }
  async function qualifiedClient() {
    const client = wahaClient();
    const server = await client.getVersion();
    if (!WAHA_ENGINES.has(server.engine)) throw new ConnectionServiceError('WAHA_ENGINE_UNSUPPORTED', 'O servidor WAHA exige um engine qualificado (GOWS ou WPP).', 503);
    if (server.version !== '2026.9.1') throw new ConnectionServiceError('WAHA_VERSION_UNSUPPORTED', 'O servidor WAHA exige a versão 2026.9.1 qualificada.', 503);
    return client;
  }
  async function getChannel(input: Scope): Promise<Channel> {
    const channel = await prisma.channel.findFirst({ where: { workspaceId: input.workspaceId, id: input.channelId } });
    if (!channel) throw new ConnectionServiceError('CHANNEL_NOT_FOUND', 'Canal não encontrado.', 404);
    if (channel.provider !== 'evolution') throw new ConnectionServiceError('CHANNEL_PROVIDER_UNSUPPORTED', 'Redundância é disponível para canais Evolution.', 400);
    return channel;
  }
  async function assertPhysicalOwnership(connection: ChannelConnection) {
    const owners = await prisma.channelConnection.findMany({ where: { provider: connection.provider, sessionName: connection.sessionName } });
    if (owners.length !== 1 || owners[0]?.id !== connection.id || owners[0]?.workspaceId !== connection.workspaceId || owners[0]?.channelId !== connection.channelId)
      throw new ConnectionServiceError('PHYSICAL_CONNECTION_CONFLICT', 'A sessão física não possui um proprietário único neste canal.', 409);
    if (connection.provider === 'evolution') {
      const channels = await prisma.channel.findMany({ where: { provider: 'evolution', providerKey: connection.sessionName } });
      if (channels.length !== 1 || channels[0]?.id !== connection.channelId || channels[0]?.workspaceId !== connection.workspaceId)
        throw new ConnectionServiceError('PHYSICAL_CONNECTION_CONFLICT', 'A sessão Evolution não possui um proprietário único neste canal.', 409);
    }
  }
  async function getConnection(input: ConnectionScope) {
    const channel = await getChannel(input);
    const connection = await prisma.channelConnection.findFirst({ where: { workspaceId: input.workspaceId, channelId: input.channelId, id: input.connectionId } });
    if (!connection) throw new ConnectionServiceError('CONNECTION_NOT_FOUND', 'Conexão não encontrada neste canal.', 404);
    await assertPhysicalOwnership(connection);
    return { channel, connection };
  }
  const whereId = (record: ChannelConnection) => ({ workspaceId_id: { workspaceId: record.workspaceId, id: record.id } });
  async function ensurePrimary(channel: Channel, db: ConnectionTransaction = prisma) {
    const primary = await db.channelConnection.upsert({
      where: { workspaceId_channelId_provider: { workspaceId: channel.workspaceId, channelId: channel.id, provider: 'evolution' } },
      create: { workspaceId: channel.workspaceId, channelId: channel.id, provider: 'evolution', sessionName: channel.providerKey, status: channel.status, eligible: channel.status === 'connected' },
      update: {}
    });
    if (!channel.activeConnectionId) {
      await db.channel.update({ where: { workspaceId_id: { workspaceId: channel.workspaceId, id: channel.id } }, data: { activeConnectionId: primary.id } });
    }
    return primary;
  }
  async function describe(channel: Channel): Promise<ChannelDto> {
    if (channel.provider !== 'evolution') return toChannelDto(channel);
    const records = await prisma.channelConnection.findMany({ where: { workspaceId: channel.workspaceId, channelId: channel.id }, orderBy: { provider: 'asc' } });
    // Never expose an active writer from another tenant/channel, even if a scalar was corrupted.
    const active = records.find(record => record.id === channel.activeConnectionId && (record.provider === 'evolution' || channel.redundancyEnabled));
    const routable = { redundancyEnabled: channel.redundancyEnabled, activeConnectionId: channel.activeConnectionId, verifiedMessagingPhoneNumber: channel.verifiedMessagingPhoneNumber, connections: records };
    const candidates = writerCandidates(routable);
    const writable = new Set(candidates.map(record => record.id));
    const writer = active ? candidates[0]?.id ?? active.id : null;
    const dto = toChannelDto(channel);
    return {
      ...dto, phoneNumber: dto.phoneNumber ?? candidates[0]?.verifiedPhoneNumber ?? null,
      status: logicalChannelStatus(records, channel.redundancyEnabled, channel.verifiedMessagingPhoneNumber) ?? channel.status, redundancyEnabled: channel.redundancyEnabled ?? false,
      redundancyAvailable: options.waha?.enabled === true && options.waha.client !== null && (options.waha.allows?.(channel.workspaceId) ?? true),
      activeConnectionId: writer, connectionTotal: 2,
      connectedCount: records.filter((record) => record.status === 'connected').length,
      connections: records.map((record) => ({
        id: record.id, channelId: record.channelId, provider: record.provider, sessionName: record.sessionName,
        status: record.status, health: record.health, verifiedPhoneNumber: record.verifiedPhoneNumber ?? null,
        eligible: writable.has(record.id), isActiveWriter: record.id === writer && writable.has(record.id),
        lastCheckedAt: record.lastCheckedAt?.toISOString() ?? null, lastError: record.lastError ?? null
      }))
    };
  }
  async function reconcileStatus(tx: ConnectionTransaction, channel: Channel) {
    const current = await tx.channel.findFirst({ where: { workspaceId: channel.workspaceId, id: channel.id } });
    if (!current) return;
    const connections = await tx.channelConnection.findMany({ where: { workspaceId: channel.workspaceId, channelId: channel.id } });
    const status = logicalChannelStatus(connections, current.redundancyEnabled, current.verifiedMessagingPhoneNumber);
    if (status && status !== current.status) await tx.channel.update({ where: { workspaceId_id: { workspaceId: channel.workspaceId, id: channel.id } }, data: { status } });
  }
  async function result(channel: Channel): Promise<ChannelOperationResultDto> { return { mode: options.evolution?.mode ?? 'real', channel: await describe(channel) }; }
  // Contract for future webhook/recovery workers: increment this channel's persisted
  // generation before any physical session lifecycle I/O, then guard every resulting
  // observation (including primary owner and secondary proof) with the same CAS.
  // A no-op arithmetic UPDATE still locks the persisted channel row. Lifecycle
  // increments use that same lock, making the version check and all probe writes atomic.
  async function commitProbe(channel: Channel, generation: number, write: (tx: ConnectionTransaction) => Promise<void>) {
    return prisma.$transaction(async (tx) => {
      const claimed = await tx.channel.updateMany({ where: { workspaceId: channel.workspaceId, id: channel.id, connectionLifecycleGeneration: generation }, data: { connectionLifecycleGeneration: { increment: 0 } } });
      if (claimed.count !== 1) return false;
      await write(tx);
      await reconcileStatus(tx, channel);
      return true;
    });
  }
  // Physical lifecycle results use their own connection token so parallel QR or
  // logout on the other provider does not cancel this session's operation.
  // Odd connection generations mean I/O is in progress; even generations are idle.
  // Probes and the future writer/router must reject odd generations. Recovery must
  // explicitly recover an abandoned odd token, never qualify it via a health probe
  // or allow an ordinary QR/logout request to replace a still-running operation.
  async function commitLifecycle(operation: ConnectionLifecycle, write: (tx: ConnectionTransaction) => Promise<void>, complete = true) {
    const { channel, connection } = operation;
    return prisma.$transaction(async (tx) => {
      const claimedChannel = await tx.channel.updateMany({ where: { workspaceId: channel.workspaceId, id: channel.id }, data: { connectionLifecycleGeneration: { increment: 0 } } });
      if (claimedChannel.count !== 1) return false;
      const claimedConnection = await tx.channelConnection.updateMany({ where: { workspaceId: connection.workspaceId, channelId: channel.id, id: connection.id, lifecycleGeneration: connection.lifecycleGeneration }, data: { lifecycleGeneration: { increment: 0 } } });
      if (claimedConnection.count !== 1) return false;
      await write(tx);
      if (complete) {
        // Discard probes begun during I/O and any duplicate completion of this token.
        await tx.channel.update({ where: { workspaceId_id: { workspaceId: channel.workspaceId, id: channel.id } }, data: { connectionLifecycleGeneration: { increment: 1 } } });
        await tx.channelConnection.update({ where: whereId(connection), data: { lifecycleGeneration: { increment: 1 } } });
      }
      await reconcileStatus(tx, channel);
      return true;
    });
  }
  async function beginConnectionLifecycle(channel: Channel, connection: ChannelConnection, write?: (tx: ConnectionTransaction, current: Channel) => Promise<void>): Promise<ConnectionLifecycle> {
    return prisma.$transaction(async (tx) => {
      const locked = await tx.channel.updateMany({ where: { workspaceId: channel.workspaceId, id: channel.id }, data: { connectionLifecycleGeneration: { increment: 0 } } });
      if (locked.count !== 1) throw new ConnectionServiceError('CHANNEL_NOT_FOUND', 'Canal não encontrado.', 404);
      const persisted = await tx.channelConnection.findFirst({ where: { workspaceId: connection.workspaceId, channelId: channel.id, id: connection.id } });
      if (!persisted) throw new ConnectionServiceError('CONNECTION_NOT_FOUND', 'Conexão não encontrada neste canal.', 404);
      if (lifecycleInProgress(persisted)) throw new ConnectionServiceError('LIFECYCLE_IN_PROGRESS', 'Esta conexão já possui uma operação em andamento. Aguarde a conclusão.', 409);
      const current = await tx.channel.update({ where: { workspaceId_id: { workspaceId: channel.workspaceId, id: channel.id } }, data: { connectionLifecycleGeneration: { increment: 1 } } });
      const currentConnection = await tx.channelConnection.update({ where: whereId(connection), data: { lifecycleGeneration: { increment: 1 } } });
      if (write) await write(tx, current);
      await reconcileStatus(tx, current);
      return { channel: current, connection: currentConnection };
    });
  }
  async function beginLifecycle(channel: Channel, write?: (tx: ConnectionTransaction, updated: Channel) => Promise<void>) {
    return prisma.$transaction(async (tx) => {
      const updated = await tx.channel.update({ where: { workspaceId_id: { workspaceId: channel.workspaceId, id: channel.id } }, data: { connectionLifecycleGeneration: { increment: 1 } } });
      if (write) await write(tx, updated);
      await reconcileStatus(tx, updated);
      return updated;
    });
  }
  async function advanceObservationGeneration(tx: ConnectionTransaction, channel: Channel) {
    await tx.channel.update({ where: { workspaceId_id: { workspaceId: channel.workspaceId, id: channel.id } }, data: { connectionLifecycleGeneration: { increment: 1 } } });
  }
  function superseded() { return new ConnectionServiceError('LIFECYCLE_SUPERSEDED', 'A conexão mudou durante esta operação. Atualize o canal.', 409); }
  /** A provider that merely did not answer is tolerated for two probes: unhealthy (and ineligible) only on the third
   * consecutive failure, so one slow answer never moves a channel. Configuration/ownership errors are not transient
   * and demote at once. */
  async function markFailure(tx: ConnectionTransaction, record: ChannelConnection, error: string) {
    const demote = error !== 'PROVIDER_UNAVAILABLE' || record.consecutiveFailures + 1 >= PROBE_FAILURE_THRESHOLD;
    await tx.channelConnection.update({ where: whereId(record), data: { health: demote ? 'unhealthy' : 'degraded', ...(demote ? { eligible: false } : {}), lastCheckedAt: new Date(), failureStartedAt: record.failureStartedAt ?? new Date(), consecutiveFailures: { increment: 1 }, lastError: error } });
  }
  async function failProbe(channel: Channel, generation: number, record: ChannelConnection, error: string) {
    return commitProbe(channel, generation, async (tx) => {
      await markFailure(tx, record, error);
      await advanceObservationGeneration(tx, channel);
    });
  }
  function confirmedPrimaryPhone(primary: ChannelConnection, secondary: ChannelConnection, currentSecondaryPhone: string | null) {
    const phone = normalizeWhatsappPhone(primary.verifiedPhoneNumber);
    // Missing owner data is not evidence of a changed identity. Reuse only a positive
    // pairing proof, matching both persisted identities and WAHA's current owner.
    return secondary.lastHealthyAt && phone && phone === secondary.verifiedPhoneNumber && phone === currentSecondaryPhone ? phone : null;
  }
  async function revalidateSecondary(tx: ConnectionTransaction, channel: Channel, primaryPhone: string | null) {
    const secondary = await tx.channelConnection.findFirst({ where: { workspaceId: channel.workspaceId, channelId: channel.id, provider: 'waha' } });
    if (!secondary || (primaryPhone && primaryPhone === secondary.verifiedPhoneNumber)) return false;
    // A WAHA that has no verified number (e.g. its engine is not connected) is not a different number: keep its own reason.
    const reason = !primaryPhone ? 'PRIMARY_PHONE_UNVERIFIED' : secondary.verifiedPhoneNumber ? 'PHONE_MISMATCH' : secondary.lastError ?? 'PHONE_UNVERIFIED';
    await tx.channelConnection.update({ where: whereId(secondary), data: { eligible: false, health: secondary.status === 'connected' ? 'degraded' : secondary.health, lastHealthyAt: null, lastError: reason } });
    return true;
  }
  async function refresh(input: ConnectionScope): Promise<ChannelOperationResultDto> {
    const { channel, connection } = await getConnection(input);
    if (lifecycleInProgress(connection)) return result(await getChannel(input));
    const generation = channel.connectionLifecycleGeneration;
    const now = new Date();
    if (connection.provider === 'evolution') {
      const client = options.evolution?.client;
      if (options.evolution?.mode === 'real' && client?.getConnectionState && client.getInstanceIdentity) {
        try {
          const state = await client.getConnectionState({ instanceName: connection.sessionName });
          const phone = state === 'open' ? normalizeWhatsappPhone(await client.getInstanceIdentity({ instanceName: connection.sessionName })) : null;
          await commitProbe(channel, generation, async (tx) => {
            const receiveLoss = state === 'open' && connection.lastError === RECEIVE_LOSS;
            const anchor = normalizeWhatsappPhone(channel.verifiedMessagingPhoneNumber) ?? normalizeWhatsappPhone(connection.verifiedPhoneNumber) ?? phone;
            const anchorMismatch = Boolean(anchor && phone && anchor !== phone);
            if (!channel.verifiedMessagingPhoneNumber && phone && anchor) await tx.channel.update({ where: { workspaceId_id: { workspaceId: channel.workspaceId, id: channel.id } }, data: { verifiedMessagingPhoneNumber: anchor } });
            await tx.channelConnection.update({ where: whereId(connection), data: { status: state === 'open' ? 'connected' : state === 'connecting' ? 'connecting' : 'disconnected', health: receiveLoss || anchorMismatch ? 'degraded' : state === 'open' && phone ? 'healthy' : 'unknown', ...(phone ? { verifiedPhoneNumber: phone } : {}), eligible: state === 'open' && Boolean(phone) && !anchorMismatch, lastCheckedAt: now,
              ...(phone ? { consecutiveFailures: 0, failureStartedAt: null, ...(anchorMismatch ? { lastHealthyAt: null, lastError: 'PHONE_MISMATCH' } : receiveLoss ? {} : { lastHealthyAt: now, lastError: null }) } : {}),
              ...(state !== 'open' && connection.lastError === RECEIVE_LOSS ? { lastError: null } : {}) } });
            const revoked = phone ? await revalidateSecondary(tx, channel, anchor) : false;
            if (state !== 'open' || (phone && (phone !== connection.verifiedPhoneNumber || !channel.verifiedMessagingPhoneNumber)) || revoked) await advanceObservationGeneration(tx, channel);
          });
        } catch { await failProbe(channel, generation, connection, 'PROVIDER_UNAVAILABLE'); }
      }
      return result(await getChannel(input));
    }
    if (!channel.redundancyEnabled) throw new ConnectionServiceError('REDUNDANCY_DISABLED', 'Habilite a redundância antes de conectar WAHA.', 409);
    const primary = await prisma.channelConnection.findFirst({ where: { workspaceId: channel.workspaceId, channelId: channel.id, provider: 'evolution' } });
    if (!primary) throw new ConnectionServiceError('CONNECTION_NOT_FOUND', 'Conexão Evolution não encontrada neste canal.', 409);
    await assertPhysicalOwnership(primary);
    try {
      const client = await qualifiedClient();
      const session = await client.getSession({ session: connection.sessionName });
      assertWahaOwnership(session, connection);
      await subscribeMissingEvents(client, session, connection);
      const status = session.status === 'WORKING' ? 'connected' : session.status === 'STOPPED' ? 'disconnected' : session.status === 'FAILED' ? 'failed' : 'connecting';
      const me = status === 'connected' ? await client.getMe({ session: connection.sessionName }) : null;
      const phone = normalizeWhatsappPhone(me?.id);
      // Verify the actual Evolution session, never a manually entered display phone.
      let primaryPhone: string | null = null;
      let observedPhone: string | null = null;
      let primaryFailed = false;
      const configuredPrimary = options.evolution?.providerConfigured ?? Boolean(options.evolution?.client);
      if (!configuredPrimary || lifecycleInProgress(primary)) {
        primaryPhone = confirmedPrimaryPhone(primary, connection, phone);
      } else if (options.evolution?.client?.getInstanceIdentity) {
        try {
          observedPhone = normalizeWhatsappPhone(await options.evolution.client.getInstanceIdentity({ instanceName: primary.sessionName }));
          primaryPhone = observedPhone ?? confirmedPrimaryPhone(primary, connection, phone);
        } catch {
          // A failed primary probe must not disable a confirmed alternative. lastHealthyAt
          // is only set for WAHA after both actual identities matched and restrictions passed.
          primaryPhone = confirmedPrimaryPhone(primary, connection, phone);
          primaryFailed = true;
        }
      }
      const restricted = me?.reachoutTimelock?.isActive || me?.messageCapping?.cappingStatus === 'CAPPED';
      const anchor = normalizeWhatsappPhone(channel.verifiedMessagingPhoneNumber);
      const knownPrimary = normalizeWhatsappPhone(primary.verifiedPhoneNumber);
      const primaryConflict = !anchor && knownPrimary && phone && knownPrimary !== phone;
      // Preserve the prior trusted account before recording a changed physical
      // primary identity. A later probe must not turn that change into new proof.
      const observedAnchor = !anchor && observedPhone && knownPrimary && observedPhone !== knownPrimary ? knownPrimary : null;
      // An owned WAHA can be the channel's first provider even while a configured
      // Evolution API is down. This is first-identity onboarding only: an old pair,
      // revoked proof or a conflicting identity must still require re-verification.
      const knownSecondary = normalizeWhatsappPhone(connection.verifiedPhoneNumber);
      const firstIdentity = !knownPrimary && !observedPhone && !connection.lastHealthyAt &&
        (!knownSecondary || knownSecondary === phone) && connection.lastError !== 'PHONE_MISMATCH';
      const establishAnchor = !anchor && options.evolution?.mode === 'real' && (!configuredPrimary || primaryFailed) &&
        !lifecycleInProgress(primary) && firstIdentity && !primaryConflict && status === 'connected' && wahaEngineReady(session) && !restricted && phone;
      primaryPhone = anchor ?? observedAnchor ?? (establishAnchor ? phone : primaryPhone);
      const reason = status !== 'connected' ? null : !wahaEngineReady(session) ? 'ENGINE_NOT_READY' : !primaryPhone ? primaryConflict ? 'PHONE_MISMATCH' : 'PRIMARY_PHONE_UNVERIFIED' : !phone ? 'PHONE_UNVERIFIED' : phone !== primaryPhone ? 'PHONE_MISMATCH' : restricted ? 'ACCOUNT_RESTRICTED' : null;
      const receiveLoss = status === 'connected' && reason === null && connection.lastError === RECEIVE_LOSS;
      const eligible = status === 'connected' && reason === null && !receiveLoss;
      const revokeProof = session.status === 'SCAN_QR_CODE' || reason === 'PHONE_MISMATCH' || reason === 'PHONE_UNVERIFIED' || Boolean(status === 'connected' && connection.lastHealthyAt && phone !== connection.verifiedPhoneNumber);
      await commitProbe(channel, generation, async (tx) => {
        if (primaryFailed) await markFailure(tx, primary, 'PROVIDER_UNAVAILABLE');
        else if (configuredPrimary && !lifecycleInProgress(primary) && options.evolution?.client?.getInstanceIdentity) {
          await tx.channelConnection.update({ where: whereId(primary), data: { ...(observedPhone ? { verifiedPhoneNumber: observedPhone, ...((anchor ?? observedAnchor) && (anchor ?? observedAnchor) !== observedPhone ? { eligible: false, lastHealthyAt: null, health: 'degraded', lastError: 'PHONE_MISMATCH' } : {}) } : {}), lastCheckedAt: now } });
        }
        if (establishAnchor || observedAnchor) await tx.channel.update({ where: { workspaceId_id: { workspaceId: channel.workspaceId, id: channel.id } }, data: { verifiedMessagingPhoneNumber: establishAnchor || observedAnchor } });
        await tx.channelConnection.update({ where: whereId(connection), data: {
          status, verifiedPhoneNumber: session.status === 'SCAN_QR_CODE' ? null : status === 'connected' ? phone : connection.verifiedPhoneNumber, health: status === 'connected' ? reason || receiveLoss ? 'degraded' : 'healthy' : status === 'failed' ? 'unhealthy' : 'unknown',
          eligible, lastCheckedAt: now, lastError: reason ?? (receiveLoss ? RECEIVE_LOSS : null),
          ...(revokeProof ? { lastHealthyAt: null } : {}),
          ...(status === 'connected' ? { connectedAt: connection.connectedAt ?? now } : {}),
          ...(eligible ? { lastHealthyAt: now, consecutiveFailures: 0, failureStartedAt: null } : {})
        } });
        // A newer identity or protective observation invalidates every older probe,
        // so it cannot restore a revoked proof, restriction or disconnected state.
        if (establishAnchor || phone !== connection.verifiedPhoneNumber || revokeProof || !eligible || primaryFailed || (observedPhone && observedPhone !== primary.verifiedPhoneNumber)) await advanceObservationGeneration(tx, channel);
      });
    } catch (error) {
      await failProbe(channel, generation, connection, error instanceof ConnectionServiceError ? error.code : 'PROVIDER_UNAVAILABLE');
      if (error instanceof ConnectionServiceError) throw error;
    }
    return result(await getChannel(input));
  }
  /** Sessions created before Talk read an event (e.g. message.reaction) keep their old subscription: bring it up to
   * date once. Best effort; WAHA restarts the session quietly and the next probe sees it working again. */
  async function subscribeMissingEvents(client: WahaClient, session: WahaSession, connection: ChannelConnection) {
    const webhook = options.waha?.webhook;
    const hooks = session.config?.webhooks;
    if (!webhook || session.status !== 'WORKING' || !Array.isArray(hooks) || !hooks.length) return;
    if (hooks.every(hook => WAHA_WEBHOOK_EVENTS.every(event => hook.events?.includes(event)))) return;
    await client.updateSession({ session: connection.sessionName, workspaceId: connection.workspaceId, channelId: connection.channelId,
      webhook: { url: `${webhook.baseUrl}/webhooks/waha/${encodeURIComponent(connection.workspaceId)}/${connection.id}`, hmacKey: webhook.hmacKey } }).catch(() => undefined);
  }
  async function stopSecondary(channel: Channel, connection: ChannelConnection, logout: boolean, disable = false) {
    await assertPhysicalOwnership(connection);
    // Revoke proof before remote I/O, even when the remote stop subsequently fails.
    const operation = await beginConnectionLifecycle(channel, connection, async (tx, current) => {
      const primary = await ensurePrimary(current, tx);
      if (disable) await tx.channel.update({ where: { workspaceId_id: { workspaceId: channel.workspaceId, id: channel.id } }, data: { redundancyEnabled: false, activeConnectionId: primary.id } });
      else if (current.activeConnectionId === connection.id) await tx.channel.update({ where: { workspaceId_id: { workspaceId: channel.workspaceId, id: channel.id } }, data: { activeConnectionId: primary.id } });
      await tx.channelConnection.update({ where: whereId(connection), data: { eligible: false, lastHealthyAt: null, ...(logout ? { verifiedPhoneNumber: null } : {}) } });
    });
    try {
      const client = await qualifiedClient();
      const remote = await client.getSession({ session: connection.sessionName });
      assertWahaOwnership(remote, connection);
      if (logout) await client.logoutSession({ session: connection.sessionName });
      await client.stopSession({ session: connection.sessionName });
    } catch (error) {
      // A stuck WAHA (timeout, 5xx, unreachable) must not trap the user: Talk stops using the connection anyway and
      // records that WAHA did not confirm. Refusals (another channel's session, unqualified engine, other 4xx) still fail.
      const unconfirmed = !(error instanceof ConnectionServiceError) && !(error instanceof WahaClientError && error.statusCode < 500);
      if (unconfirmed) {
        await commitLifecycle(operation, async (tx) => {
          await tx.channelConnection.update({ where: whereId(connection), data: { status: 'disconnected', health: 'unknown', verifiedPhoneNumber: logout ? null : connection.verifiedPhoneNumber, lastHealthyAt: null, eligible: false, disconnectedAt: new Date(), lastError: 'REMOTE_STOP_UNCONFIRMED' } });
        });
        return;
      }
      if (!(error instanceof WahaClientError && error.statusCode === 404)) {
        await commitLifecycle(operation, (tx) => markFailure(tx, connection, error instanceof ConnectionServiceError ? error.code : 'PROVIDER_UNAVAILABLE')); throw error;
      }
    }
    await commitLifecycle(operation, async (tx) => {
      await tx.channelConnection.update({ where: whereId(connection), data: { status: 'disconnected', health: 'unknown', verifiedPhoneNumber: logout ? null : connection.verifiedPhoneNumber, lastHealthyAt: null, eligible: false, disconnectedAt: new Date(), lastError: null } });
    });
  }
  return {
    describe, ensurePrimary, refresh, getConnection,
    async reconcile(input: Scope): Promise<ChannelDto> {
      const channel = await getChannel(input);
      await prisma.$transaction(async tx => {
        const locked = await tx.channel.updateMany({ where: { workspaceId: input.workspaceId, id: input.channelId }, data: { connectionLifecycleGeneration: { increment: 0 } } });
        if (locked.count) await reconcileStatus(tx, channel);
      });
      return describe(await getChannel(input));
    },
    async finishPrimaryLifecycle(operation: ConnectionLifecycle) { await commitLifecycle(operation, async () => {}); },
    async beginPrimaryLifecycle(channel: Channel) {
      const primary = await prisma.channelConnection.findFirst({ where: { workspaceId: channel.workspaceId, channelId: channel.id, provider: 'evolution' } }) ?? await ensurePrimary(channel);
      return beginConnectionLifecycle(channel, primary, async (tx, current) => {
        await ensurePrimary(current, tx);
        await tx.channelConnection.update({ where: whereId(primary), data: { eligible: false, health: 'unknown', lastHealthyAt: null } });
        // Primary maintenance is not evidence of a new account. Keep the last
        // positively verified phone and the secondary proof until a changed identity is observed.
      });
    },
    async completePrimaryLifecycle(operation: ConnectionLifecycle, data: Prisma.ChannelUpdateInput) {
      const { channel, connection: primary } = operation;
      const committed = await commitLifecycle(operation, async (tx) => {
        const updated = await tx.channel.update({ where: { workspaceId_id: { workspaceId: channel.workspaceId, id: channel.id } }, data });
        await tx.channelConnection.update({ where: whereId(primary), data: { status: updated.status, eligible: updated.status === 'connected', health: 'unknown', ...(updated.status === 'disconnected' ? { disconnectedAt: new Date() } : {}) } });
      });
      if (!committed) throw superseded();
      return getChannel({ workspaceId: channel.workspaceId, channelId: channel.id });
    },
    async setRedundancy(input: Scope & { enabled: boolean }): Promise<ChannelOperationResultDto> {
      const channel = await getChannel(input);
      if (input.enabled) wahaClient();
      // Staged rollout: a workspace outside the list keeps Evolution only, exactly as before.
      if (input.enabled && options.waha?.allows && !options.waha.allows(input.workspaceId)) throw new ConnectionServiceError('WAHA_DISABLED', 'A segunda conexão (WAHA) ainda não está liberada para este espaço de trabalho.', 503);
      if (input.enabled) {
        await beginLifecycle(channel, async (tx, current) => {
          const secondary = await tx.channelConnection.findFirst({ where: { workspaceId: input.workspaceId, channelId: input.channelId, provider: 'waha' } });
          if (secondary && lifecycleInProgress(secondary)) throw new ConnectionServiceError('LIFECYCLE_IN_PROGRESS', 'Esta conexão já possui uma operação em andamento. Aguarde a conclusão.', 409);
          const primary = await ensurePrimary(current, tx);
          const active = current.activeConnectionId ? await tx.channelConnection.findFirst({ where: { workspaceId: input.workspaceId, channelId: input.channelId, id: current.activeConnectionId } }) : null;
          await tx.channelConnection.upsert({ where: { workspaceId_channelId_provider: { workspaceId: input.workspaceId, channelId: input.channelId, provider: 'waha' } }, create: { workspaceId: input.workspaceId, channelId: input.channelId, provider: 'waha', sessionName: wahaSessionName(input.workspaceId, input.channelId) }, update: {} });
          await tx.channel.update({ where: { workspaceId_id: { workspaceId: input.workspaceId, id: input.channelId } }, data: { redundancyEnabled: true, activeConnectionId: active?.id ?? primary.id } });
        });
        return result(await getChannel(input));
      }
      const secondary = await prisma.channelConnection.findFirst({ where: { workspaceId: input.workspaceId, channelId: input.channelId, provider: 'waha' } });
      if (secondary) await stopSecondary(channel, secondary, false, true);
      else {
        const primary = await ensurePrimary(channel);
        await prisma.channel.update({ where: { workspaceId_id: { workspaceId: input.workspaceId, id: input.channelId } }, data: { redundancyEnabled: false, activeConnectionId: primary.id, connectionLifecycleGeneration: { increment: 1 } } });
      }
      return result(await getChannel(input));
    },
    async startQr(input: ConnectionScope): Promise<ChannelQrResultDto> {
      const { channel, connection } = await getConnection(input);
      if (connection.provider !== 'waha') throw new ConnectionServiceError('USE_EVOLUTION_QR', 'Use o QR Evolution para esta conexão.', 400);
      if (!channel.redundancyEnabled) throw new ConnectionServiceError('REDUNDANCY_DISABLED', 'Habilite a redundância antes de conectar WAHA.', 409);
      const operation = await beginConnectionLifecycle(channel, connection, async (_tx, current) => {
        if (!current.redundancyEnabled) throw new ConnectionServiceError('REDUNDANCY_DISABLED', 'Habilite a redundância antes de conectar WAHA.', 409);
      });
      try {
        const client = await qualifiedClient();
        let session: WahaSession;
        try { session = await client.getSession({ session: connection.sessionName }); }
        catch (error) {
          if (!(error instanceof WahaClientError && error.statusCode === 404)) throw error;
          await client.createSession({ session: connection.sessionName, workspaceId: input.workspaceId, channelId: input.channelId,
            ...(options.waha?.webhook ? { webhook: { url: `${options.waha.webhook.baseUrl}/webhooks/waha/${encodeURIComponent(input.workspaceId)}/${connection.id}`, hmacKey: options.waha.webhook.hmacKey } } : {}) });
          session = await client.getSession({ session: connection.sessionName });
        }
        assertWahaCanPair(session, connection);
        const preparing = await commitLifecycle(operation, async (tx) => {
          await tx.channelConnection.update({ where: whereId(connection), data: { status: 'connecting', health: 'unknown', eligible: false, lastError: null } });
        }, false);
        if (!preparing) throw superseded();
        const target = { session: connection.sessionName };
        let pairingRequested = false;
        let restarted = false;
        let started = false;
        let stillStarting = session.status === 'STARTING' && !wahaEngineReady(session);
        let deadline = Date.now() + WAHA_QR_WAIT_MS;
        while (true) {
          // An already-starting session gets the full wait before one restart.
          // Stop/start preserves the WhatsApp link and is never used on WORKING.
          const needsRestart = session.status === 'FAILED' || (stillStarting && Date.now() >= deadline);
          if (needsRestart) {
            if (restarted) throw new ConnectionServiceError('WAHA_SESSION_FAILED', 'A sessão WAHA falhou ao iniciar. Gere o QR novamente para tentar de novo.', 503);
            await client.stopSession(target);
            restarted = true;
          }
          if (needsRestart || (!started && session.status === 'STOPPED')) {
            await client.startSession(target);
            started = true;
            stillStarting = false;
            deadline = Date.now() + WAHA_QR_WAIT_MS;
            session = await client.getSession(target);
            assertWahaCanPair(session, connection);
            continue;
          }
          // The QR endpoint can hang while the engine is STARTING.
          if (session.status === 'SCAN_QR_CODE') {
            // A restart can recover the same account. Clear previous proof only
            // once the provider actually asks to establish a new pairing.
            if (!pairingRequested) {
              const cleared = await commitLifecycle(operation, async (tx) => {
                await tx.channelConnection.update({ where: whereId(connection), data: { verifiedPhoneNumber: null, lastHealthyAt: null } });
              }, false);
              if (!cleared) throw superseded();
              pairingRequested = true;
            }
            const issuedAt = new Date();
            const qrCode = await client.getQr(target).catch((error: unknown) => {
              // It can rotate or be consumed between the status read and the QR read.
              if (error instanceof WahaClientError && error.statusCode === 422) return null;
              throw error;
            });
            if (qrCode) {
              const expiresAt = new Date(issuedAt.getTime() + 20_000).toISOString();
              if (!await commitLifecycle(operation, async () => {})) throw superseded();
              return { mode: 'real', channel: await describe(await getChannel(input)), connectionId: connection.id, provider: 'waha', qrCode, qr: { payload: qrCode, expiresAt, issuedAt: issuedAt.toISOString() } };
            }
          }
          const remaining = deadline - Date.now();
          if (remaining <= 0) throw new ConnectionServiceError('WAHA_QR_PENDING', 'A sessão WAHA ainda está iniciando. Aguarde a atualização do QR Code.', 503);
          await new Promise((resolve) => setTimeout(resolve, Math.min(WAHA_QR_POLL_MS, remaining)));
          session = await client.getSession(target);
          assertWahaCanPair(session, connection);
          stillStarting = stillStarting && session.status === 'STARTING' && !wahaEngineReady(session);
        }
      } finally { await commitLifecycle(operation, async () => {}); }
    },
    async disconnect(input: ConnectionScope): Promise<ChannelOperationResultDto> {
      const { channel, connection } = await getConnection(input);
      if (connection.provider !== 'waha') throw new ConnectionServiceError('USE_EVOLUTION_DISCONNECT', 'Use a operação Evolution para esta conexão.', 400);
      await stopSecondary(channel, connection, true);
      return result(await getChannel(input));
    },
    async deleteSecondary(channel: Channel) {
      const secondary = await prisma.channelConnection.findFirst({ where: { workspaceId: channel.workspaceId, channelId: channel.id, provider: 'waha' } });
      if (!secondary) return;
      await assertPhysicalOwnership(secondary);
      const operation = await beginConnectionLifecycle(channel, secondary);
      try { const client = await qualifiedClient(); assertWahaOwnership(await client.getSession({ session: secondary.sessionName }), secondary); await client.deleteSession({ session: secondary.sessionName }); }
      catch (error) { if (!(error instanceof WahaClientError && error.statusCode === 404)) throw error; }
      finally { await commitLifecycle(operation, async () => {}); }
    }
  };
}

/** Ingress observation, deliberately separate from lifecycle/probe I/O. The caller
 * owns workspace -> channel -> physical locks and a current authenticated source.
 * Connected is a status fact, never a new same-number/eligibility certificate.
 * QR bytes stay in the private receipt; realtime obligation references that receipt.
 */
export async function applyAuthenticatedConnectionObservation(tx: Prisma.TransactionClient, event: Extract<import('../messaging/normalized-event.js').NormalizedMessagingEvent, {
    kind: 'control';
}>) {
    const source = event.context;
    const { enterCanonicalTransaction } = await import('../messaging/canonical-boundary.js');
    await enterCanonicalTransaction(tx, source);
    if (!source.connectionId)
        return { applied: false, reason: 'channel_control_requires_physical_source' };
    const connection = await tx.channelConnection.findUniqueOrThrow({ where: { id: source.connectionId } });
    const channel = await tx.channel.findUniqueOrThrow({ where: { id: source.channelId } });
    const status = event.control === 'qr' ? 'connecting' : event.status;
    // Evolution reconnects in place (connecting, then open a second later). The primary is back in use when it says it
    // is open as the same account, like the periodic probe decides; a different or unknown account waits for the probe.
    // The WAHA secondary always waits: it is only usable once its number is proven against the primary.
    const observedPhone = event.control === 'connection' ? normalizeWhatsappPhone(event.phone ?? null) : null;
    const knownPhone = normalizeWhatsappPhone(connection.verifiedPhoneNumber);
    const anchor = normalizeWhatsappPhone(channel.verifiedMessagingPhoneNumber) ?? (connection.provider === 'evolution' ? knownPhone ?? observedPhone : null);
    if (connection.provider === 'evolution' && observedPhone && anchor && !channel.verifiedMessagingPhoneNumber) {
        await tx.channel.update({ where: { workspaceId_id: { workspaceId: source.workspaceId, id: source.channelId } }, data: { verifiedMessagingPhoneNumber: anchor } });
    }
    const primaryBack = status === 'connected' && connection.provider === 'evolution' && observedPhone !== null && (!anchor || anchor === observedPhone) && (knownPhone === null || knownPhone === observedPhone);
    await tx.channelConnection.update({ where: { workspaceId_id: { workspaceId: source.workspaceId, id: connection.id } }, data: { status,
            ...(status === 'connected' ? primaryBack ? { eligible: true, verifiedPhoneNumber: observedPhone } : {} : { eligible: false, health: 'unknown', lastHealthyAt: connection.provider === 'waha' && event.control !== 'qr' ? connection.lastHealthyAt : null, ...(event.control === 'qr' && connection.provider === 'waha' ? { verifiedPhoneNumber: null } : {}) }),
            ...(status === 'disconnected' || status === 'failed' ? { disconnectedAt: new Date(source.observedAt) } : {}) } });
    if (connection.provider === 'evolution' && observedPhone && ((knownPhone && observedPhone !== knownPhone) || (anchor && observedPhone !== anchor))) {
        await tx.channelConnection.update({ where: { workspaceId_id: { workspaceId: source.workspaceId, id: connection.id } }, data: { eligible: false, verifiedPhoneNumber: observedPhone } });
        await tx.channelConnection.updateMany({ where: { workspaceId: source.workspaceId, channelId: source.channelId, provider: 'waha', ...(anchor ? { OR: [{ verifiedPhoneNumber: null }, { verifiedPhoneNumber: { not: anchor } }] } : {}) }, data: { eligible: false, lastHealthyAt: null, health: 'degraded', lastError: 'PHONE_MISMATCH' } });
    }
    const peers = await tx.channelConnection.findMany({ where: { workspaceId: source.workspaceId, channelId: source.channelId } });
    const logicalStatus = logicalChannelStatus(peers, channel.redundancyEnabled, anchor) ?? channel.status;
    if (channel.status !== logicalStatus)
        await tx.channel.update({ where: { workspaceId_id: { workspaceId: source.workspaceId, id: source.channelId } }, data: { status: logicalStatus } });
    // Invalidate a probe which started before this authenticated observation.
    await tx.channel.update({ where: { workspaceId_id: { workspaceId: source.workspaceId, id: source.channelId } }, data: { connectionLifecycleGeneration: { increment: 1 } } });
    return { applied: true, reason: null, connectionId: connection.id, status, qr: event.control === 'qr' ? { private: true, observedAt: source.observedAt } : null };
}
