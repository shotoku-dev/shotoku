import { canonicalJson, sha256Hex } from "./integrity.js";
import type { Policy } from "./types.js";

/**
 * The fingerprint of a policy: `sha256:` of its canonical JSON once
 * validated. Comments, key order and layout in the YAML do not change it;
 * any rule, limit, role or setting does. Recorded on every decision, so a
 * verdict can be tied to the exact policy that gave it.
 */
export function policyFingerprint(policy: Policy): string {
  return sha256Hex(canonicalJson(policy));
}
