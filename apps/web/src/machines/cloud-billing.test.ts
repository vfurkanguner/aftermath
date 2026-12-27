import type { CloudBilling } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import { cloudOffered } from "./cloud-billing";

const billing = (over: Partial<CloudBilling>): CloudBilling => ({ on: false, canPay: true, hosts: 0, hostsMax: 3, offers: {}, autoAdd: false, packages: [], ...over });

test("a cloud host is offered only where one can be had", () => {
  expect(cloudOffered(undefined)).toBe(false);
  expect(cloudOffered(null)).toBe(false);
  expect(cloudOffered(billing({ setUp: false }))).toBe(false);
  expect(cloudOffered(billing({ on: true, setUp: false }))).toBe(false);
  expect(cloudOffered(billing({ on: true }))).toBe(true);
  expect(cloudOffered(billing({ setUp: true }))).toBe(true);
});
