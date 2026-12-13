import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";

export type DirectEndpointRegistration = {
  directEndpoint: string | null;
  directEndpointSource: "configured" | "client-reported" | null;
  directEndpointListener: { scheme: "ws"; port: number; path: string } | null;
};

// Match the Apple client's preference for the private network, then its primary
// LAN interface. These are address preferences, not restrictions on endpoints.
function addressPriority(name: string, address: NetworkInterfaceInfo): number {
  const octets = address.address.split(".").map(Number);
  const privateNetwork = address.family === "IPv4"
    ? octets[0] === 100 && octets[1]! >= 64 && octets[1]! <= 127
    : /^f[cd]/i.test(address.address);
  return (privateNetwork ? 0 : name === "en0" ? 2 : 4) + (address.family === "IPv6" ? 1 : 0);
}

export function selectDirectEndpoint(
  configuredEndpoint: string | null,
  port: number | null,
  path: string,
  bindAddress: string,
  interfaces = networkInterfaces(),
): DirectEndpointRegistration {
  if (configuredEndpoint) {
    return { directEndpoint: configuredEndpoint, directEndpointSource: "configured", directEndpointListener: null };
  }
  if (port === null) {
    return { directEndpoint: null, directEndpointSource: null, directEndpointListener: null };
  }
  const listener = { scheme: "ws" as const, port, path };
  const wildcard = bindAddress === "0.0.0.0" || bindAddress === "::";
  const candidates = Object.entries(interfaces).flatMap(([name, addresses]) =>
    (addresses ?? []).filter((address) => !address.internal &&
      (bindAddress !== "0.0.0.0" || address.family === "IPv4") &&
      (address.family !== "IPv6" || !address.scopeid))
      .map((address) => ({ name, ...address, priority: addressPriority(name, address) })));
  candidates.sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name) || a.address.localeCompare(b.address));
  const address = wildcard ? candidates[0]?.address : bindAddress;
  if (!address) {
    // Let the registry combine its observed peer address with this listener.
    return { directEndpoint: null, directEndpointSource: null, directEndpointListener: listener };
  }
  const host = address.includes(":") ? `[${address}]` : address;
  return { directEndpoint: `ws://${host}:${port}${path}`, directEndpointSource: "client-reported", directEndpointListener: listener };
}
