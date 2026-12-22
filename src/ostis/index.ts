/*
 * Public headless Stage 2 barrel (`src/ostis/`).
 * Exports pure ES2023 WebSocket transport, typed `sc-server@0.10.2+` JSON-RPC client,
 * keynode cache, auxiliary address ledger, graph puller/pusher, echo suppressor,
 * live `ScEvent` bridge, and `OstisSyncEngine` (`ScMemorySyncPort`).
 */

export {
  ActionRunner,
  type ActionClassInfo,
  type ActionRunnerOptions,
  type ActionRunOptions,
  type ActionRunResult,
  type ActionRunStatus,
  type ListActionClassesOptions,
  type ScActionRunnerPort,
} from './actionRunner.ts';
export {
  AuxAddrLedger,
  type AuxAddrLedgerOptions,
  type AuxAddrLedgerStats,
  type FormatAuxRecord,
  type MainIdtfAuxRecord,
  type MembershipArcRecord,
  type ReusedKeynodeRecord,
  type SharedMainIdtfAuxRecord,
  type SystemIdtfAuxRecord,
} from './auxAddrLedger.ts';
export {
  decodeWireLinkContent,
  encodeScgContentForWire,
  isSupportedFormatIdtf,
  NREL_FORMAT_IDTF,
  resolveFormatIdtfForContent,
  type EncodedWireLinkContent,
} from './contentCodec.ts';
export {
  EchoSuppressor,
  type EchoSuppressorOptions,
  type EchoSuppressorStats,
  type ObservedScEvent,
} from './echoSuppressor.ts';
export {
  EventBridge,
  type EventBridgeOptions,
  type EventBridgeTrackedContext,
  type ScEventBridgePort,
  type ScEventHydrationPort,
} from './eventBridge.ts';
export {
  buildDesiredWatches,
  watchSubscriptionKey,
  type ActiveEventSubscription,
  type DesiredWatchSpec,
  type WatchTargetRole,
} from './eventBridgeWatches.ts';
export {
  GraphPuller,
  type KbSearchHit,
  type KbSearchOptions,
  type PullOptions,
  type PullResult,
  type ScGraphPullPort,
  type TemplatePullResult,
} from './graphPuller.ts';
export {
  GraphPusher,
  type CreatedConnectorMutation,
  type GraphPushOptions,
  type PushMutationCallback,
  type ScGraphPushPort,
} from './graphPusher.ts';
export {
  CORE_SYSTEM_KEYNODE_IDTFS,
  KeynodeCache,
  WELL_KNOWN_KEYNODE_TYPES,
  type KeynodeCacheOptions,
  type ScKeynodeQueryPort,
} from './keynodeCache.ts';
export { ScProtocolClient } from './protocolClient.ts';
export {
  OstisSyncEngine,
  type OstisPullOptions,
  type OstisPushOptions,
  type OstisSyncEngineOptions,
  type OstisTrackProjectionOptions,
  type ScSessionResetEvent,
  type ScSessionResetListener,
  type ScSessionResetReason,
} from './syncEngine.ts';
export {
  isValidScEventId,
  SC_EVENT_TYPE,
  SC_LINK_CONTENT_TYPE,
  ScServerError,
  WS_READY_STATE,
  type KeynodeResolveSpec,
  type OstisScheduler,
  type OstisTimerHandle,
  type ScBatchItemOutcome,
  type ScConnectorEndpointRef,
  type ScConstructionItem,
  type ScCreateByScsItem,
  type ScCreateConnectorItem,
  type ScCreateLinkItem,
  type ScCreateNodeItem,
  type ScErrorCode,
  type ScEventCreateSpec,
  type ScEventType,
  type ScFindKeynodeRequest,
  type ScKeynodeRequest,
  type ScLinkContentKind,
  type ScLinkContentTypeCode,
  type ScLinkContentValue,
  type ScResolveKeynodeRequest,
  type ScRpcCallOptions,
  type ScRpcResponse,
  type ScRpcTransport,
  type ScSetLinkContentItem,
  type ScTemplateInput,
  type ScTemplateMatch,
  type ScTemplateParams,
  type ScTemplateTriple,
  type ScTemplateTripleItem,
  type ScWireAction,
  type ScWireErrorItem,
  type ScWireEventFrame,
  type ScWireEventListener,
  type ScWireRequest,
  type WebSocketCloseEventLike,
  type WebSocketFactory,
  type WebSocketLike,
  type WebSocketMessageEventLike,
  type WsTransportOptions,
} from './types.ts';
export { isValidScAddr, isValidWireSystemIdtf } from './wireValidation.ts';
export { WsTransport } from './wsTransport.ts';
