/**
 * CIT-858: the Databricks, Snowflake and external-store connection tests
 * resolve their destination through `dns.promises.Resolver` before any SDK or
 * socket is used. A test that drives a real adapter answers that lookup with a
 * public address so it never depends on the network.
 */
import * as dns from "dns";

export const PUBLIC_TEST_IP = "93.184.216.34";

export function stubPublicDns(): void {
  jest
    .spyOn(dns.promises.Resolver.prototype, "resolve4")
    .mockResolvedValue([PUBLIC_TEST_IP]);
  jest
    .spyOn(dns.promises.Resolver.prototype, "resolve6")
    .mockRejectedValue(
      Object.assign(new Error("queryAaaa ENODATA"), { code: "ENODATA" }),
    );
}
