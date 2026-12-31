import type { Build, Capabilities, SavedAssignment, Target } from '@surf-ace/protocol/outbound';

export type { Build, Capabilities, Target };
export type StoredAssignment = SavedAssignment;

export type Fields = Record<string, unknown>;
export type Envelope = Fields & { v: 1; type: string; id: string };

export class FleetError extends Error {
  constructor(readonly code: string, message: string, readonly details?: Fields) {
    super(message);
  }
}

export function record(value: unknown): Fields {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new FleetError('invalid_message', 'Expected a JSON object');
  }
  return value as Fields;
}

export function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new FleetError('invalid_message', 'Expected an array');
  return value;
}

export function text(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new FleetError('invalid_message', 'Expected a nonempty string');
  }
  return value;
}

export function positive(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new FleetError('invalid_message', 'Expected a positive integer');
  }
  return value;
}

export function decimal(value: unknown): string {
  const spelling = text(value);
  if (!/^(0|[1-9][0-9]*)$/.test(spelling)) {
    throw new FleetError('invalid_message', 'Expected a canonical unsigned decimal string');
  }
  return spelling;
}

function creationRef(value: unknown): string {
  const ref = decimal(value);
  if (ref === '0') throw new FleetError('invalid_inventory', 'Creation references start at one');
  return ref;
}

export function envelope(value: Fields): Envelope {
  if (value.v !== 1) throw new FleetError('unsupported_version', 'Expected Surf Ace wire version 1');
  return { ...value, v: 1, type: text(value.type), id: text(value.id) };
}

export function peerCapabilities(value: unknown): Capabilities {
  const fields = record(value);
  if (fields.binaryParts !== true) throw new FleetError('invalid_message', 'Expected binaryParts capability');
  return {
    actions: array(fields.actions).map(text) as Capabilities['actions'],
    contentKinds: array(fields.contentKinds).map(text) as Capabilities['contentKinds'],
    annotations: array(fields.annotations).map(text) as Capabilities['annotations'],
    binaryParts: fields.binaryParts,
    ...(fields.notes === undefined ? {} : { notes: array(fields.notes).map(text) as Capabilities['notes'] }),
  };
}

export function peerBuild(value: unknown): Build {
  const fields = record(value);
  return { version: text(fields.version), commit: text(fields.commit), platform: text(fields.platform) };
}

type Claim = { ref: string; assignment: StoredAssignment | null };
export type WindowClaim = Claim & { panes: Claim[] };
export type Inventory = {
  revision: number;
  windows: WindowClaim[];
  releases: Claim[];
};

export function inventory(message: Envelope): Inventory {
  function claim(value: unknown): Claim {
    const fields = record(value);
    const assignment = fields.assignment === null ? null : record(fields.assignment);
    return {
      ref: creationRef(fields.ref),
      assignment: assignment && { id: text(assignment.id), generation: positive(assignment.generation) },
    };
  }
  const windows = array(message.windows).map(window => ({
    ...claim(window),
    panes: array(record(window).panes).map(claim),
  }));
  const releases = array(message.releases).map(claim);
  const claims = windows.flatMap(window => [window.ref, ...window.panes.map(pane => pane.ref)]);
  const retired = new Set(releases.map(release => release.ref));
  if (new Set(claims).size !== claims.length || claims.some(ref => retired.has(ref))) {
    throw new FleetError('invalid_inventory', 'Creation references must be unique and live claims cannot be releases');
  }
  return { revision: positive(message.revision), windows, releases };
}

export function target(value: unknown): Target {
  const fields = record(value);
  return {
    fleetId: text(fields.fleetId),
    installationId: text(fields.installationId),
    windowId: text(fields.windowId),
    windowGeneration: positive(fields.windowGeneration),
    paneId: text(fields.paneId),
    paneGeneration: positive(fields.paneGeneration),
  };
}
