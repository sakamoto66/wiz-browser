/** The Jev judges a drilldown uses, when the policy has them. */

import type { Policy } from "../../core/types.ts";
import type { FieldJudge, LinkChooser } from "./types.ts";

export function drilldownJudges(policy: Policy): { linkChooser: LinkChooser | null; fieldJudge: FieldJudge | null } {
  const linkChooser: LinkChooser | null = policy.detailLink
    ? { calls: policy.calls, detailLink: policy.detailLink.bind(policy) }
    : null;
  const fieldJudge: FieldJudge | null =
    policy.matchFields && policy.selectBlocks
      ? {
          calls: policy.calls,
          matchFields: policy.matchFields.bind(policy),
          selectBlocks: policy.selectBlocks.bind(policy),
        }
      : null;
  return { linkChooser, fieldJudge };
}
