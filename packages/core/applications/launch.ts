function isLocalApplicationHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host.endsWith(".localhost") || host === "127.0.0.1" || host === "::1";
}

export function validatedApplicationLaunch(url: string, endpointId: string): string {
  const address = new URL(url);
  const dedicatedPath =
    address.hostname.startsWith(`${endpointId}.`) && address.pathname === "/.__multica/launch";
  const publicOriginPath = address.pathname === `/app/${endpointId}/.__multica/launch`;
  const safeProtocol =
    address.protocol === "https:" ||
    (address.protocol === "http:" && isLocalApplicationHost(address.hostname));
  if (
    (!dedicatedPath && !publicOriginPath) ||
    address.username ||
    address.password ||
    address.hash ||
    [...address.searchParams.keys()].length !== 1 ||
    !/^[a-f0-9]{64}$/.test(address.searchParams.get("ticket") ?? "") ||
    !safeProtocol
  )
    throw new Error("Invalid application launch URL");
  return url;
}
