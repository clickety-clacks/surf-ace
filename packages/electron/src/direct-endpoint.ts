import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";

export type DirectEndpointRegistration = {
  directEndpoint: string | null;
  directEndpointSource: "configured" | "client-reported" | null;
  directEndpointListener: { scheme: "ws"; port: number; path: string } | null;
};

// Match the Apple client's usable-address rules before considering a route.
function isUsableAddress(address: NetworkInterfaceInfo): boolean {
  if (address.internal) return false;
  if (address.family === "IPv6") {
    const value = address.address.toLowerCase();
    return !address.scopeid && value !== "::" && value !== "::1" &&
      !value.startsWith("fe80:") && !value.startsWith("ff");
  }
  const octets = address.address.split(".").map(Number);
  return octets.length === 4 && octets[0] !== 0 && octets[0] !== 127 && octets[0]! < 224 &&
    !(octets[0] === 169 && octets[1] === 254);
}

function tailnetPriority(address: NetworkInterfaceInfo): number | undefined {
  if (address.family === "IPv6") {
    return address.address.toLowerCase().startsWith("fd7a:115c:a1e0:") ? 1 : undefined;
  }
  const octets = address.address.split(".").map(Number);
  return octets[0] === 100 && octets[1]! >= 64 && octets[1]! <= 127 ? 0 : undefined;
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
  const candidates = Object.values(interfaces).flatMap(addresses => addresses ?? [])
    .filter(address => isUsableAddress(address) &&
      (bindAddress !== "0.0.0.0" || address.family === "IPv4"))
    .flatMap(address => {
      const priority = tailnetPriority(address);
      return priority === undefined ? [] : [{ address: address.address, priority }];
    });
  candidates.sort((a, b) => a.priority - b.priority || a.address.localeCompare(b.address));
  const address = wildcard ? candidates[0]?.address : bindAddress;
  if (!address) {
    // Without a shared tailnet route, the registry observes the address the OS
    // actually used to reach it. Interface names cannot distinguish LAN from bridges.
    return { directEndpoint: null, directEndpointSource: null, directEndpointListener: listener };
  }
  const host = address.includes(":") ? `[${address}]` : address;
  return { directEndpoint: `ws://${host}:${port}${path}`, directEndpointSource: "client-reported", directEndpointListener: listener };
}
