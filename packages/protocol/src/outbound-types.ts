// Generated from outbound.schema.json by scripts/generate-outbound-types.mjs.

export type Build = {
  version: string;
  commit: string;
  platform: string;
};

export type ContentKind = "url" | "html" | "pdf" | "image" | "markdown" | "terminal" | "video" | "canvas";

export type Capabilities = {
  actions: Array<"show" | "split" | "open" | "close" | "inspect" | "capture" | "resize" | "rename" | "history" | "history.move" | "clear" | "read" | "native.list" | "native.launch" | "native.status" | "target.register" | "target.apply" | "annotations.remove" | "browser.snapshot" | "browser.click" | "browser.type" | "browser.fill" | "browser.press" | "browser.scroll" | "browser.select" | "browser.back" | "browser.forward" | "browser.reload">;
  contentKinds: Array<ContentKind>;
  annotations: Array<"append" | "consume">;
  binaryParts: true;
  notes?: Array<"store-v1">;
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
  friendlyChatName?: string;
  providerName?: string;
  conversationRef?: string;
} | {
  kind: "html" | "markdown" | "pdf" | "image" | "canvas" | "video";
  file: Blob;
  friendlyChatName?: string;
  providerName?: string;
  sourcePath?: string;
  conversationRef?: string;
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

export type BrowserExpect = {
  browserEpoch: string;
  entryId: string;
  documentId: string;
};

export type BrowserRef = string;

export type BrowserRefTarget = {
  ref: BrowserRef;
};

export type BrowserPointTarget = {
  point: Point;
};

export type BrowserView = {
  browserEpoch: string;
  entryId: string;
  contentRevision: number;
  documentId: string;
  url: string;
  title: string;
  loading: boolean;
  drawingMode: boolean;
  viewport: Viewport;
};

export type BrowserFrame = {
  frame: string;
  parent: string | null;
  owner: BrowserRef | null;
  url: string;
  origin: string;
  rect: Rect | null;
  available: boolean;
  reason?: string;
};

export type BrowserNode = {
  ref: BrowserRef;
  role: string;
  name: string;
  frame: string;
  rect: Rect | null;
  inViewport: boolean;
  value?: string;
  description?: string;
  level?: number;
  states: Array<"focused" | "focusable" | "editable" | "disabled" | "readonly" | "required" | "invalid" | "checked" | "mixed" | "pressed" | "selected" | "expanded" | "collapsed" | "multiselectable" | "busy">;
  options?: Array<{
    value: string;
    label: string;
    selected: boolean;
  }>;
  children?: Array<BrowserNode>;
};

export type BrowserHit = {
  ref: BrowserRef | null;
  role?: string;
  name?: string;
  matched: boolean;
};

export type BrowserResult = {
  view: BrowserView;
  frames?: Array<BrowserFrame>;
  nodes?: Array<BrowserNode>;
  hit?: BrowserHit;
  focused?: BrowserHit | null;
  selected?: Array<string>;
  dispatched?: {
    point?: Point;
    delta?: Point;
  };
  blockedBy?: "dialog" | "unresponsive";
  dialog?: {
    kind: "alert" | "confirm" | "prompt" | "beforeunload";
    message: string;
  };
};

export type InvokeBrowserSnapshot = {
  v: 1;
  type: "invoke";
  id: string;
  target: Target;
  controllerId: string;
  requestId: string;
  action: "browser.snapshot";
  args: {
    interactive: boolean;
  };
};

export type InvokeBrowserClick = {
  v: 1;
  type: "invoke";
  id: string;
  target: Target;
  controllerId: string;
  requestId: string;
  action: "browser.click";
  args: {
    expect: BrowserExpect;
    target: BrowserRefTarget | BrowserPointTarget;
  };
};

export type InvokeBrowserType = {
  v: 1;
  type: "invoke";
  id: string;
  target: Target;
  controllerId: string;
  requestId: string;
  action: "browser.type";
  args: {
    expect: BrowserExpect;
    target: BrowserRefTarget | null;
    text: string;
  };
};

export type InvokeBrowserFill = {
  v: 1;
  type: "invoke";
  id: string;
  target: Target;
  controllerId: string;
  requestId: string;
  action: "browser.fill";
  args: {
    expect: BrowserExpect;
    target: BrowserRefTarget;
    text: string;
  };
};

export type InvokeBrowserPress = {
  v: 1;
  type: "invoke";
  id: string;
  target: Target;
  controllerId: string;
  requestId: string;
  action: "browser.press";
  args: {
    expect: BrowserExpect;
    target: BrowserRefTarget | null;
    key: string;
  };
};

export type InvokeBrowserScroll = {
  v: 1;
  type: "invoke";
  id: string;
  target: Target;
  controllerId: string;
  requestId: string;
  action: "browser.scroll";
  args: {
    expect: BrowserExpect;
    target: BrowserRefTarget | BrowserPointTarget | null;
    mode: "by" | "into_view";
    delta: Point | null;
  };
};

export type InvokeBrowserSelect = {
  v: 1;
  type: "invoke";
  id: string;
  target: Target;
  controllerId: string;
  requestId: string;
  action: "browser.select";
  args: {
    expect: BrowserExpect;
    target: BrowserRefTarget;
    values: Array<string>;
  };
};

export type InvokeBrowserBack = {
  v: 1;
  type: "invoke";
  id: string;
  target: Target;
  controllerId: string;
  requestId: string;
  action: "browser.back";
  args: {
    expect: BrowserExpect;
  };
};

export type InvokeBrowserForward = {
  v: 1;
  type: "invoke";
  id: string;
  target: Target;
  controllerId: string;
  requestId: string;
  action: "browser.forward";
  args: {
    expect: BrowserExpect;
  };
};

export type InvokeBrowserReload = {
  v: 1;
  type: "invoke";
  id: string;
  target: Target;
  controllerId: string;
  requestId: string;
  action: "browser.reload";
  args: {
    expect: BrowserExpect;
  };
};

export type Invoke = InvokeShow | InvokeOpen | InvokeSplit | InvokeClose | InvokeInspect | InvokeCapture | InvokeResize | InvokeRename | InvokeHistory | InvokeHistoryMove | InvokeClear | InvokeRead | InvokeNativeList | InvokeNativeLaunch | InvokeNativeStatus | InvokeTargetRegister | InvokeTargetApply | InvokeAnnotationsRemove | InvokeBrowserSnapshot | InvokeBrowserClick | InvokeBrowserType | InvokeBrowserFill | InvokeBrowserPress | InvokeBrowserScroll | InvokeBrowserSelect | InvokeBrowserBack | InvokeBrowserForward | InvokeBrowserReload;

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

export type ResultState = "pending" | "committed" | "dispatched" | "loading" | "loaded" | "displayed" | "failed" | "superseded" | "not_committed";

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
  browser?: BrowserResult;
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
  formatVersion?: 1;
  coordinateSpace?: "viewport-points";
  presentationRevision?: number;
  conversationRef?: string;
  markedPreview?: string;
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
  formatVersion?: 1;
  coordinateSpace?: "viewport-points";
  presentationRevision?: number;
  conversationRef?: string;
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
  notesRevision?: NotesRevisionLink;
};

export type AnnotationAppended = {
  v: 1;
  type: "annotation.appended";
  id: string;
  sourceId: string;
  cursor: Cursor;
  duplicate: boolean;
  committedAt: string;
  noteId?: string;
  revisionId?: string;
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
  formatVersion?: 1;
  coordinateSpace?: "viewport-points";
  presentationRevision?: number;
  conversationRef?: string;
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

export type NotesAsset = {
  sha256: string;
  byteLength: string;
  mediaType: string;
};

export type NotesView = {
  viewId: string;
  formatVersion: 1;
  coordinateSpace: "viewport-points";
  viewport: Viewport;
  presentationRevision: number;
  cleanImage: NotesAsset;
  markedPreview: NotesAsset;
  strokes: Array<JournalStroke>;
  origin: Record<string, unknown>;
  context: Record<string, unknown>;
  conversationRef?: string;
};

export type NotesRevision = {
  noteId: string;
  revisionId: string;
  parentRevisionId: string | null;
  savedAt: number;
  text?: string;
  views: Array<NotesView>;
  legacy?: NotesLegacy;
};

export type NotesSummary = {
  noteId: string;
  latestRevisionId: string;
  state: "open" | "closed";
  createdAt: number;
  updatedAt: number;
  closedAt: number | null;
  aliases?: Array<string>;
  canonicalNoteId?: string;
  summaryMemberId?: string;
};

export type NotesRequest = {
  requestId: string;
  noteId: string;
  revisionId: string;
  viewId: string | null;
  conversationRef: string | null;
  unassigned: boolean;
  status: "pending" | "accepted" | "answered";
  createdAt: number;
  responderId: string | null;
  acceptedAt: number | null;
  acceptanceId?: string | null;
  acceptingConversationRef?: string | null;
};

export type NotesReply = {
  replyId: string;
  requestId: string;
  noteId: string;
  revisionId: string;
  responderId: string;
  text: string;
  createdAt: number;
  acceptanceId?: string | null;
};

export type NotesFilter = {
  state?: "open" | "closed";
  status?: "pending" | "accepted" | "answered" | "outstanding";
  unassigned?: boolean;
  conversationRef?: string;
  responderId?: string;
  legacyFrameId?: string;
};

export type NotesReceipt = {
  operation: string;
  entityId: string;
  committedAt: number;
  sequence: string;
  duplicate: boolean;
  applied?: boolean;
};

export type NotesSave = {
  v: 1;
  type: "notes.save";
  id: string;
  revision: NotesRevision;
  uploads?: Array<Blob>;
  journalSource?: NotesJournalSource;
};

export type NotesSend = {
  v: 1;
  type: "notes.send";
  id: string;
  requestId: string;
  noteId: string;
  revisionId: string;
  viewId: string | null;
};

export type NotesAccept = {
  v: 1;
  type: "notes.accept";
  id: string;
  requestId: string;
  responderId: string;
  acceptanceId?: string;
  acceptingConversationRef?: string;
};

export type NotesReplyWrite = {
  v: 1;
  type: "notes.reply";
  id: string;
  replyId: string;
  requestId: string;
  responderId: string;
  text: string;
  acceptanceId?: string;
};

export type NotesClose = {
  v: 1;
  type: "notes.close";
  id: string;
  operationId: string;
  noteId: string;
};

export type NotesUnassign = {
  v: 1;
  type: "notes.unassign";
  id: string;
  requestId: string;
};

export type NotesList = {
  v: 1;
  type: "notes.list";
  id: string;
  filter?: NotesFilter;
};

export type NotesListed = {
  v: 1;
  type: "notes.listed";
  id: string;
  notes: Array<NotesSummary>;
  requests: Array<NotesRequest>;
};

export type NotesGet = {
  v: 1;
  type: "notes.get";
  id: string;
  noteId: string;
  revisionId?: string;
};

export type NotesGot = {
  v: 1;
  type: "notes.got";
  id: string;
  note: NotesSummary;
  revisions: Array<NotesRevision>;
  requests: Array<NotesRequest>;
  replies: Array<NotesReply>;
  acceptances?: Array<NotesAcceptance>;
  journalRecords?: Array<NotesJournalMaterial>;
  family?: NotesSummary;
  members?: Array<NotesSummary>;
};

export type NotesAssetGet = {
  v: 1;
  type: "notes.asset.get";
  id: string;
  asset: NotesAsset;
};

export type NotesAssetResult = {
  v: 1;
  type: "notes.asset";
  id: string;
  asset: Blob;
};

export type NotesCommitted = {
  v: 1;
  type: "notes.committed";
  id: string;
  receipt: NotesReceipt;
};

export type NotesWait = {
  v: 1;
  type: "notes.wait";
  id: string;
  filter?: NotesFilter;
};

export type NotesAvailable = {
  v: 1;
  type: "notes.available";
  id: string;
  requests: Array<NotesRequest>;
};

export type NotesChanges = {
  v: 1;
  type: "notes.changes";
  id: string;
  after: string;
  wait?: boolean;
};

export type NotesChanged = {
  v: 1;
  type: "notes.changed";
  id: string;
  sequence: string;
  reset: boolean;
  notes: Array<NotesSummary>;
};

export type NotesLegacy = {
  record: Record<string, unknown>;
  installationId?: string | null;
  sourceId?: string | null;
  windowId: string | null;
  paneId: string | null;
  committedAt?: number | null;
  cleanImage: NotesAsset;
  conversationRef?: string;
};

export type NotesAcceptance = {
  requestId: string;
  noteId: string;
  revisionId: string;
  acceptanceId: string | null;
  responderId: string;
  acceptingConversationRef: string | null;
  acceptedAt: number;
  retiredAt: number | null;
};

export type NotesRequeue = {
  v: 1;
  type: "notes.requeue";
  id: string;
  retirementId: string;
  requestId: string;
  acceptanceId: string;
  responderId: string;
  acceptingConversationRef: string;
  retired: true;
};

export type NotesJournalSource = {
  installationId: string;
  sourceEpoch: string;
  sourceEventId: string;
  viewId: string | null;
};

export type NotesRevisionLink = {
  noteId: string;
  revisionId: string;
  viewId: string | null;
};

export type NotesJournalMaterial = {
  record: Record<string, unknown>;
  installationId?: string | null;
  sourceId?: string | null;
  windowId: string | null;
  paneId: string | null;
  committedAt?: number | null;
  cleanImage: NotesAsset;
  conversationRef?: string;
  noteId: string;
  revisionId: string;
  viewId: string | null;
};

export type OutboundMessage = Hello | Welcome | Announce | Assign | Confirm | Confirmed | List | Directory | Invoke | Status | Result | ErrorReply | TransferReady | TransferComplete | TransferAbort | AnnotationAppend | AnnotationAppended | AnnotationWatch | AnnotationResume | AnnotationWatching | AnnotationRecord | AnnotationHistoryGap | AnnotationAck | AnnotationGapAck | AnnotationAcked | AnnotationLeaseReplaced | AnnotationConsumerRetired | AnnotationRetire | AnnotationRetired | NotesSave | NotesSend | NotesAccept | NotesReplyWrite | NotesClose | NotesUnassign | NotesList | NotesListed | NotesGet | NotesGot | NotesAssetGet | NotesAssetResult | NotesCommitted | NotesWait | NotesAvailable | NotesChanges | NotesChanged | NotesRequeue;
