// Generated from outbound.schema.json by scripts/generate-outbound-types.mjs.

export type Build = {
  version: string;
  commit: string;
  platform: string;
};

export type ContentKind = "url" | "html" | "pdf" | "image" | "markdown" | "terminal" | "video" | "canvas";

export type Capabilities = {
  actions: Array<"show" | "split" | "open" | "close" | "inspect" | "capture" | "resize" | "rename" | "history" | "history.move" | "clear" | "read" | "native.list" | "native.launch" | "native.status" | "target.register" | "target.apply" | "annotations.remove">;
  contentKinds: Array<ContentKind>;
  annotations: Array<"append" | "consume">;
  binaryParts: true;
};

export type SavedAssignment = {
  id: string;
  generation: number;
};

export type PaneClaim = {
  ref: string;
  assignment: SavedAssignment | null;
};

export type WindowClaim = {
  ref: string;
  assignment: SavedAssignment | null;
  panes: Array<PaneClaim>;
};

export type PaneKey = {
  paneId: string;
  paneGeneration: number;
};

export type PaneRef = {
  ref: string;
  assignment: PaneKey | null;
};

export type Target = {
  fleetId: string;
  installationId: string;
  windowId: string;
  windowGeneration: number;
  paneId: string;
  paneGeneration: number;
};

export type PaneAssignment = {
  ref: string;
  paneId: string;
  paneLabel: number;
  paneGeneration: number;
};

export type WindowAssignment = {
  ref: string;
  windowId: string;
  windowLabel: string;
  windowGeneration: number;
  panes: Array<PaneAssignment>;
};

export type DirectoryPane = {
  paneId: string;
  paneLabel: number;
  paneGeneration: number;
};

export type DirectoryWindow = {
  installationId: string;
  online: boolean;
  windowId: string;
  windowLabel: string;
  windowGeneration: number;
  panes: Array<DirectoryPane>;
};

export type SplitDirection = "horizontal" | "vertical";

export type Layout = {
  pane: PaneRef;
} | {
  splitId: string;
  direction: SplitDirection;
  weights: Array<number>;
  children: Array<Layout>;
};

export type Blob = {
  transferId: string;
  byteLength: string;
  mediaType: string;
  sha256: string;
  name?: string;
};

export type Point = {
  x: number;
  y: number;
};

export type Rect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type Viewport = {
  x: number;
  y: number;
  width: number;
  height: number;
  scale: number;
  scrollOffset: Point;
};

export type Entry = {
  entryId: string;
  kind: "url" | "html" | "pdf" | "image" | "markdown" | "terminal" | "video" | "canvas" | "native_app" | "compositor_app" | "empty";
  url?: string;
  mediaType?: string;
  name?: string;
  targetId?: string;
};

export type LaunchMode = "new_instance" | "attach_or_launch";

export type RegistrationState = "before_attach" | "attached";

export type RestoreReason = "initial_apply" | "resume_restore" | "manual_restore" | "confirmed_restore";

export type NativeSpec = {
  kind: "native_app" | "compositor_app";
  appId: string;
  args: Array<string>;
  launchMode: LaunchMode;
  confirmed: true;
  cwd?: string;
  env?: Record<string, string>;
};

export type NativeDescriptor = {
  appId: string;
  kind: "native_app" | "compositor_app";
  launchModes: Array<LaunchMode>;
};

export type ShowArgs = {
  kind: "url" | "terminal";
  url: string;
} | {
  kind: "html" | "markdown" | "pdf" | "image" | "canvas" | "video";
  file: Blob;
};

export type AgentHello = {
  v: 1;
  type: "hello";
  id: string;
  role: "agent";
  controllerId: string;
  fleetId: string | null;
  build: Build;
  capabilities: Capabilities;
};

export type Hello = AgentHello | DisplayHello;

export type Announce = {
  v: 1;
  type: "announce";
  id: string;
  revision: number;
  windows: Array<WindowClaim>;
  releases: Array<PaneClaim>;
};

export type Assign = {
  v: 1;
  type: "assign";
  id: string;
  revision: number;
  windows: Array<WindowAssignment>;
  released: Array<{
    ref: string;
  }>;
};

export type Confirm = {
  v: 1;
  type: "confirm";
  id: string;
  revision: number;
};

export type Confirmed = {
  v: 1;
  type: "confirmed";
  id: string;
  revision: number;
};

export type List = {
  v: 1;
  type: "list";
  id: string;
};

export type Directory = {
  v: 1;
  type: "directory";
  id: string;
  fleetId: string;
  revision: number;
  windows: Array<DirectoryWindow>;
};

export type InvokeShow = {
  v: 1;
  type: "invoke";
  id: string;
  target: Target;
  controllerId: string;
  requestId: string;
  action: "show";
  args: ShowArgs;
};

export type InvokeOpen = {
  v: 1;
  type: "invoke";
  id: string;
  target: Target;
  controllerId: string;
  requestId: string;
  action: "open";
  args: {
    expectedInventoryRevision: number;
  };
};

export type InvokeSplit = {
  v: 1;
  type: "invoke";
  id: string;
  target: Target;
  controllerId: string;
  requestId: string;
  action: "split";
  args: {
    expectedTopologyRevision: number;
    direction: SplitDirection;
    count: number;
  };
};

export type InvokeClose = {
  v: 1;
  type: "invoke";
  id: string;
  target: Target;
  controllerId: string;
  requestId: string;
  action: "close";
  args: {
    expectedInventoryRevision: number;
    expectedTopologyRevision: number;
    scope: "pane" | "window";
    affected: Array<PaneKey>;
  };
};

export type InvokeInspect = {
  v: 1;
  type: "invoke";
  id: string;
  target: Target;
  controllerId: string;
  requestId: string;
  action: "inspect";
  args: Record<string, never>;
};

export type InvokeCapture = {
  v: 1;
  type: "invoke";
  id: string;
  target: Target;
  controllerId: string;
  requestId: string;
  action: "capture";
  args: {
    entryId: string | null;
    includeDrawings: boolean;
  };
};

export type InvokeResize = {
  v: 1;
  type: "invoke";
  id: string;
  target: Target;
  controllerId: string;
  requestId: string;
  action: "resize";
  args: {
    expectedTopologyRevision: number;
    splitId: string;
    children: Array<PaneKey>;
    weights: Array<number>;
  };
};

export type InvokeRename = {
  v: 1;
  type: "invoke";
  id: string;
  target: Target;
  controllerId: string;
  requestId: string;
  action: "rename";
  args: {
    expectedTopologyRevision: number;
    name: string | null;
  };
};

export type InvokeHistory = {
  v: 1;
  type: "invoke";
  id: string;
  target: Target;
  controllerId: string;
  requestId: string;
  action: "history";
  args: Record<string, never>;
};

export type InvokeHistoryMove = {
  v: 1;
  type: "invoke";
  id: string;
  target: Target;
  controllerId: string;
  requestId: string;
  action: "history.move";
  args: {
    expectedContentRevision: number;
    direction: "back" | "forward";
  };
};

export type InvokeClear = {
  v: 1;
  type: "invoke";
  id: string;
  target: Target;
  controllerId: string;
  requestId: string;
  action: "clear";
  args: {
    expectedContentRevision: number;
  };
};

export type InvokeRead = {
  v: 1;
  type: "invoke";
  id: string;
  target: Target;
  controllerId: string;
  requestId: string;
  action: "read";
  args: Record<string, never>;
};

export type InvokeNativeList = {
  v: 1;
  type: "invoke";
  id: string;
  target: Target;
  controllerId: string;
  requestId: string;
  action: "native.list";
  args: Record<string, never>;
};

export type InvokeNativeLaunch = {
  v: 1;
  type: "invoke";
  id: string;
  target: Target;
  controllerId: string;
  requestId: string;
  action: "native.launch";
  args: {
    appId: string;
    args: Array<string>;
    launchMode: LaunchMode;
    confirmed: true;
    cwd?: string;
    env?: Record<string, string>;
  };
};

export type InvokeNativeStatus = {
  v: 1;
  type: "invoke";
  id: string;
  target: Target;
  controllerId: string;
  requestId: string;
  action: "native.status";
  args: {
    targetId?: string;
  };
};

export type InvokeTargetRegister = {
  v: 1;
  type: "invoke";
  id: string;
  target: Target;
  controllerId: string;
  requestId: string;
  action: "target.register";
  args: {
    spec: NativeSpec;
    expectedTargetEpoch: number | null;
    registrationState: RegistrationState;
  };
};

export type InvokeTargetApply = {
  v: 1;
  type: "invoke";
  id: string;
  target: Target;
  controllerId: string;
  requestId: string;
  action: "target.apply";
  args: {
    targetId: string;
    targetEpoch: number;
    restoreReason: RestoreReason;
  };
};

export type InvokeAnnotationsRemove = {
  v: 1;
  type: "invoke";
  id: string;
  target: Target;
  controllerId: string;
  requestId: string;
  action: "annotations.remove";
  args: {
    frameId: string;
    strokeIds: Array<string>;
  };
};

export type Invoke = InvokeShow | InvokeOpen | InvokeSplit | InvokeClose | InvokeInspect | InvokeCapture | InvokeResize | InvokeRename | InvokeHistory | InvokeHistoryMove | InvokeClear | InvokeRead | InvokeNativeList | InvokeNativeLaunch | InvokeNativeStatus | InvokeTargetRegister | InvokeTargetApply | InvokeAnnotationsRemove;

export type Status = {
  v: 1;
  type: "status";
  id: string;
  target: Target;
  controllerId: string;
  requestId: string;
};

export type ErrorReply = {
  v: 1;
  type: "error";
  id: string;
  code: string;
  message: string;
  details?: Record<string, unknown>;
};

export type ResultState = "pending" | "committed" | "loading" | "loaded" | "displayed" | "failed" | "superseded" | "not_committed";

export type WindowRef = {
  ref: string;
  assignment: {
    windowId: string;
    windowGeneration: number;
  } | null;
};

export type Composition = {
  outputId: string;
  logicalRect: Rect;
  pixelRect: Rect;
  rotation: number;
  scale: number;
};

export type NativeObservation = "applied" | "pending" | "failed" | "unavailable";

export type Result = {
  v: 1;
  type: "result";
  id: string;
  controllerId: string;
  requestId: string;
  state: ResultState;
  code?: string;
  message?: string;
  details?: Record<string, unknown>;
  stage?: "save" | "launch" | "load" | "paint" | "capture";
  entryId?: string | null;
  contentRevision?: number;
  presentationRevision?: number;
  inventoryRevision?: number;
  topologyRevision?: number;
  layout?: Layout;
  window?: WindowRef;
  panes?: Array<PaneRef>;
  closed?: Array<PaneKey>;
  name?: string | null;
  history?: Array<Entry>;
  content?: Entry | null;
  selection?: string | null;
  viewport?: Viewport | null;
  annotation?: {
    saved: boolean;
    delivery: "none" | "pending" | "delivered" | "gap";
  };
  png?: Blob;
  width?: number;
  height?: number;
  composition?: Composition;
  targets?: Array<NativeDescriptor>;
  targetId?: string;
  targetEpoch?: number;
  registrationState?: RegistrationState;
  launchToken?: string;
  nativeHost?: NativeObservation;
  overlayRegions?: NativeObservation;
  focused?: boolean;
  accessoryCount?: number;
  frameId?: string;
  removedStrokeIds?: Array<string>;
};

export type TransferReady = {
  v: 1;
  type: "transfer.ready";
  transferId: string;
  nextOffset: string;
  bytes: string;
};

export type TransferComplete = {
  v: 1;
  type: "transfer.complete";
  transferId: string;
  byteLength: string;
};

export type TransferAbort = {
  v: 1;
  type: "transfer.abort";
  transferId: string;
  code: string;
  message: string;
};

export type Cursor = {
  epoch: string;
  sequence: string;
};

export type CursorPosition = {
  epoch: string;
  sequence: string;
};

export type JournalStroke = {
  strokeId: string;
  points: Array<{
    x: number;
    y: number;
    pressure?: number;
  }>;
  bbox: Rect;
  startedAt: number;
  endedAt: number;
};

export type JournalFrame = {
  frameId: string;
  contextKey: string;
  openedAt: number;
  updatedAt: number;
  viewport: Viewport;
  strokes: Array<JournalStroke>;
  image: Blob;
  url?: string;
};

export type ProducerSource = {
  windowRef: string;
  windowAssignment: SavedAssignment | null;
  paneRef: string;
  paneAssignment: SavedAssignment | null;
};

export type JournalSource = {
  sourceId: string;
  windowId: string | null;
  paneId: string | null;
};

export type ProducerRecord = {
  sourceEpoch: string;
  sourceSequence: string;
  sourceEventId: string;
  source: ProducerSource;
  kind: "frame_commit";
  entryId: string;
  frame: JournalFrame;
} | {
  sourceEpoch: string;
  sourceSequence: string;
  sourceEventId: string;
  source: ProducerSource;
  kind: "live_delta";
  entryId: string;
  frameId: string;
  viewport: Viewport;
  strokes: Array<JournalStroke>;
  sourceTimestamp: string;
} | {
  sourceEpoch: string;
  sourceSequence: string;
  sourceEventId: string;
  source: ProducerWindowSource;
  kind: "source_gap";
  lostFromSequence: string;
  lostThroughSequence: string;
  reason: "source_retention_overflow" | "source_record_rejected";
};

export type AnnotationAppend = {
  v: 1;
  type: "annotation.append";
  id: string;
  record: ProducerRecord;
};

export type AnnotationAppended = {
  v: 1;
  type: "annotation.appended";
  id: string;
  sourceId: string;
  cursor: Cursor;
  duplicate: boolean;
  committedAt: string;
};

export type AnnotationWatch = {
  v: 1;
  type: "annotation.watch";
  id: string;
  consumerId: string;
  fromCursor?: Cursor;
};

export type AnnotationResume = {
  v: 1;
  type: "annotation.resume";
  id: string;
  consumerId: string;
};

export type AnnotationWatching = {
  v: 1;
  type: "annotation.watching";
  id: string;
  consumerId: string;
  leaseId: string;
  ackCursor: CursorPosition | null;
  initialFromCursor: Cursor;
  availableFromCursor: Cursor | null;
  headCursor: Cursor | null;
  historyCompleteSinceStart: boolean;
};

export type JournalRecord = {
  sourceEpoch: string;
  sourceSequence: string;
  sourceEventId: string;
  source: JournalSource;
  kind: "frame_commit";
  entryId: string;
  frame: JournalFrame;
} | {
  sourceEpoch: string;
  sourceSequence: string;
  sourceEventId: string;
  source: JournalSource;
  kind: "live_delta";
  entryId: string;
  frameId: string;
  viewport: Viewport;
  strokes: Array<JournalStroke>;
  sourceTimestamp: string;
} | {
  sourceEpoch: string;
  sourceSequence: string;
  sourceEventId: string;
  source: JournalGapSource;
  kind: "source_gap";
  lostFromSequence: string;
  lostThroughSequence: string;
  reason: "source_retention_overflow" | "source_record_rejected";
};

export type AnnotationRecord = {
  v: 1;
  type: "annotation.record";
  eventId: string;
  consumerId: string;
  leaseId: string;
  cursor: Cursor;
  installationId: string;
  record: JournalRecord;
  committedAt: string;
};

export type AnnotationHistoryGap = {
  v: 1;
  type: "annotation.history_gap";
  eventId: string;
  consumerId: string;
  leaseId: string;
  gapId: string;
  requestedCursor: CursorPosition;
  availableFromCursor: Cursor | null;
  throughCursor: CursorPosition;
  headCursor: Cursor | null;
  reason: "cursor_expired" | "epoch_changed";
};

export type AnnotationAck = {
  v: 1;
  type: "annotation.ack";
  id: string;
  consumerId: string;
  leaseId: string;
  throughCursor: Cursor;
};

export type AnnotationGapAck = {
  v: 1;
  type: "annotation.gap.ack";
  id: string;
  consumerId: string;
  leaseId: string;
  gapId: string;
};

export type AnnotationAcked = {
  v: 1;
  type: "annotation.acked";
  id: string;
  consumerId: string;
  ackCursor: CursorPosition;
  gapId?: string;
};

export type AnnotationLeaseReplaced = {
  v: 1;
  type: "annotation.lease_replaced";
  eventId: string;
  consumerId: string;
  leaseId: string;
};

export type AnnotationConsumerRetired = {
  v: 1;
  type: "annotation.consumer_retired";
  eventId: string;
  consumerId: string;
  leaseId: string;
};

export type AnnotationRetire = {
  v: 1;
  type: "annotation.retire";
  id: string;
  consumerId: string;
  expectedAckCursor: CursorPosition | null;
  discardUnacknowledged: true;
};

export type AnnotationRetired = {
  v: 1;
  type: "annotation.retired";
  id: string;
  consumerId: string;
  expectedAckCursor: CursorPosition | null;
  discardedFromCursor: Cursor | null;
  discardedThroughCursor: Cursor | null;
};

export type FreshDisplayHello = {
  v: 1;
  type: "hello";
  id: string;
  role: "display";
  fleetId: null;
  installationId: null;
  build: Build;
  capabilities: Capabilities;
};

export type BoundDisplayHello = {
  v: 1;
  type: "hello";
  id: string;
  role: "display";
  fleetId: string;
  installationId: string;
  build: Build;
  capabilities: Capabilities;
};

export type DisplayHello = FreshDisplayHello | BoundDisplayHello;

export type AgentWelcome = {
  v: 1;
  type: "welcome";
  id: string;
  fleetId: string;
  sessionId: string;
  build: Build;
  capabilities: Capabilities;
};

export type DisplayWelcome = {
  v: 1;
  type: "welcome";
  id: string;
  fleetId: string;
  sessionId: string;
  build: Build;
  capabilities: Capabilities;
  installationId: string;
  highestRef: string;
};

export type Welcome = AgentWelcome | DisplayWelcome;

export type ProducerWindowSource = {
  windowRef: string;
  windowAssignment: SavedAssignment | null;
};

export type JournalGapSource = {
  sourceId: string;
  windowId: string | null;
  paneId: null;
};

export type InventoryRecoveryDetails = {
  acceptedRevision: number | null;
  highestRef: string;
  retiredRefs: Array<string>;
};

export type RetiredInventoryDetails = {
  acceptedRevision: number | null;
  highestRef: string;
  retiredRefs: Array<string>;
  ref: string;
};

export type TransactionRetiredRefDetails = {
  ref: string;
};

export type RetiredRefDetails = RetiredInventoryDetails | TransactionRetiredRefDetails;

export type RejectedAssignmentDetails = {
  ref: string;
};

export type OutboundMessage = Hello | Welcome | Announce | Assign | Confirm | Confirmed | List | Directory | Invoke | Status | Result | ErrorReply | TransferReady | TransferComplete | TransferAbort | AnnotationAppend | AnnotationAppended | AnnotationWatch | AnnotationResume | AnnotationWatching | AnnotationRecord | AnnotationHistoryGap | AnnotationAck | AnnotationGapAck | AnnotationAcked | AnnotationLeaseReplaced | AnnotationConsumerRetired | AnnotationRetire | AnnotationRetired;
