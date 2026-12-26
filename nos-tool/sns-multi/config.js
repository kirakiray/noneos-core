export const SNS_TEST_PORTS = [3011, 3012, 3013, 3014];
export const SNS_TEST_ACCOUNTS = ["sns-a", "sns-b", "sns-c", "sns-d"];
export const SNS_TEST_RELAY = "ws://localhost:8081";

export function snsTestOrigin(port) {
  return `http://localhost:${port}`;
}

export function snsTestTarget(port, account, relay = SNS_TEST_RELAY) {
  const url = new URL("/nos-tool/sns/", snsTestOrigin(port));
  url.searchParams.set("account", account);
  url.searchParams.set("relay", relay);
  url.searchParams.set("peerLocal", "1");
  return url.href;
}

export function snsTestBootstrap(port, account, relay = SNS_TEST_RELAY) {
  const url = new URL("/nos-tool/sns-multi/bootstrap.html", snsTestOrigin(port));
  url.searchParams.set("account", account);
  url.searchParams.set("relay", relay);
  url.searchParams.set("peerLocal", "1");
  return url.href;
}
