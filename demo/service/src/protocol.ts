export type Wire = Record<string, unknown> & { v: 1; type: string; id: string };
export type Fields = Record<string, unknown>;

export class ProtocolError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export function object(value: unknown): Fields {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ProtocolError('invalid_message', 'Expected an object');
  }
  return value as Fields;
}

export function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) {
    throw new ProtocolError('invalid_message', 'Expected an array');
  }
  return value;
}

export function string(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ProtocolError('invalid_message', 'Expected a nonempty string');
  }
  return value;
}

export function integer(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new ProtocolError('invalid_message', 'Expected a positive integer');
  }
  return value;
}

export function wire(value: unknown): Wire {
  const message = object(value);
  if (message.v !== 1) {
    throw new ProtocolError('invalid_message', 'Expected wire version 1');
  }
  return { ...message, v: 1, type: string(message.type), id: string(message.id) };
}

export type Inventory = {
  revision: number;
  windows: { ref: string; panes: { ref: string }[] }[];
  releases: { ref: string }[];
};

export function inventory(message: Wire): Inventory {
  const ref = (value: unknown) => ({ ref: string(object(value).ref) });
  const windows = list(message.windows).map(value => ({
    ...ref(value),
    panes: list(object(value).panes).map(ref),
  }));
  const releases = list(message.releases).map(ref);
  const claims = windows.flatMap(window => [window.ref, ...window.panes.map(pane => pane.ref)]);
  const retired = new Set(releases.map(release => release.ref));
  if (new Set(claims).size !== claims.length || claims.some(claim => retired.has(claim))) {
    throw new ProtocolError('invalid_inventory', 'Creation references must be unique and live claims cannot be releases');
  }
  return { revision: integer(message.revision), windows, releases };
}

export type Target = {
  fleetId: string;
  installationId: string;
  windowId: string;
  windowGeneration: number;
  paneId: string;
  paneGeneration: number;
};

export function target(value: unknown): Target {
  const fields = object(value);
  return {
    fleetId: string(fields.fleetId),
    installationId: string(fields.installationId),
    windowId: string(fields.windowId),
    windowGeneration: integer(fields.windowGeneration),
    paneId: string(fields.paneId),
    paneGeneration: integer(fields.paneGeneration),
  };
}
