// The shared-file hold: a feature waits to be planned while another feature's unmerged branch
// changes code outside every feature's module (the design system, Core, the app shell). Planned
// beside it, the new feature reads main without those changes and builds its own copies, and the two
// branches then conflict in files `rn2native feature sync` can't settle.
import { isScaffoldFile } from "./feature.ts";
import { run } from "./util.ts";

/** A file outside every feature's module, that the scaffold doesn't manage: one features share. */
export const isSharedCode = (path: string): boolean =>
  /^(ios|android)\//.test(path) &&
  !/^ios\/Modules\/(Sources\/Features|Tests\/Features)\//.test(path) &&
  !/^android\/feature\//.test(path) &&
  !isScaffoldFile(path);

export type Pending = { feature: string; files: string[] };

const git = (root: string, args: string[]) => run("git", args, { cwd: root, timeoutMinutes: 1 });

/**
 * Other features' branches that change shared code main doesn't have yet: files changed on the
 * branch since it left main whose content still differs from main's. A branch merged by squash
 * left its commits behind but not its content, so it doesn't count.
 */
export const pendingShared = (root: string, feature: string, main = "main"): Pending[] => {
  const branches = git(root, ["for-each-ref", "--format=%(refname:short)", "refs/heads/feature/"]).stdout.split("\n").filter(Boolean);
  return branches.flatMap((branch) => {
    const other = branch.slice("feature/".length);
    if (other === feature) return [];
    const changed = git(root, ["diff", "--name-only", `${main}...${branch}`]).stdout.split("\n").filter(isSharedCode);
    if (!changed.length) return [];
    const differs = git(root, ["diff", "--name-only", main, branch, "--", ...changed]).stdout.split("\n").filter(Boolean);
    return differs.length ? [{ feature: other, files: differs }] : [];
  });
};

/** What to do about each pending branch, one message each. */
export const holdMessage = (feature: string, pending: Pending[]): string[] =>
  pending.map(
    (p) =>
      `${p.feature} changes shared code main doesn't have yet (${p.files.slice(0, 3).join(", ")}${p.files.length > 3 ? `, ${p.files.length - 3} more` : ""}): merge its PR into main, then run ${feature}, so its plan builds on that code instead of making its own`,
  );

