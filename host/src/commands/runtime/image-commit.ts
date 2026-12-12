// forge image commit [--vm]: a read-only query, which the laptop's `forge install` runs over SSH: the
// commit agent-base was built from, nothing when there is no image. forge image build's switch
// (image-build.ts) hands it `commit`.
import type { Context } from "../../../../shared/src/system/context.ts";
import { latestImageCommit, type InstanceKind } from "../../services/incus/containers.ts";

export async function imageCommit(ctx: Context, kind: InstanceKind = "container"): Promise<number> {
  const commit = await latestImageCommit(ctx, kind);
  if (commit) ctx.out(commit);
  return 0;
}
