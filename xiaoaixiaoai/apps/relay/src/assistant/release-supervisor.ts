import type { ReleaseReport, Supervision } from "@xiaoaixiaoai/protocol";
import type { AssistantOptions } from "./assistant-ports.ts";
import { sameReleaseTarget, unmetReleaseChecks } from "./release-verification.ts";

export interface ReleasePorts {
  now: () => number;
  closed: () => boolean;
  opts: Pick<AssistantOptions, "releaseReportsEnabled">;
}

interface Owner {
  entries: () => readonly Supervision[];
  commit: (sup: Supervision, change: Pick<Supervision, "grants" | "lastSummary">) => void;
}

export function preserveReleaseRecord(existing: Supervision | undefined, s: Supervision) {
  const previousRelease = existing?.grants?.release;
  const release = s.grants?.release;
  if (previousRelease && release) {
    const before = previousRelease.verification;
    const after = release.verification;
    const sameGrant = before && after && before.id === after.id;
    const sameRelease =
      previousRelease.agent === release.agent &&
      previousRelease.sessionKey === release.sessionKey &&
      (before && after ? sameReleaseTarget(before, after) : previousRelease.target === release.target);
    // A draft may be older than the latest report or submission on the active grant.
    if (sameGrant || (previousRelease.requested && sameRelease)) {
      s.grants = { ...s.grants, release: previousRelease };
    }
  }
}

/** The authenticated reporter can update checks on existing reservations.
 * Passing preflight grants no access to an agent, draft, or dispatch port. */
export class ReleaseSupervisor {
  private readonly ports: ReleasePorts;
  private readonly owner: Owner;

  constructor(ports: ReleasePorts, owner: Owner) {
    this.ports = ports;
    this.owner = owner;
  }

  jobs() {
    if (this.ports.closed() || !this.ports.opts.releaseReportsEnabled) return [];
    return this.owner.entries().flatMap((sup) => {
      const release = sup.grants?.release;
      const v = release?.verification;
      if (!release || !v || sup.expiresAt <= this.ports.now()) return [];
      return [
        {
          releaseId: v.id,
          project: v.project,
          version: v.version,
          environment: v.environment,
          preflightChecks: v.preflightChecks,
          acceptanceChecks: v.acceptanceChecks,
          preflightSequence: v.preflight?.sequence ?? 0,
          acceptanceSequence: v.acceptance?.sequence ?? 0,
          ...(release.requested
            ? { submitted: { runId: release.requested.runId, artifactSha256: release.requested.artifactSha256 } }
            : {}),
        },
      ];
    });
  }

  submit(report: ReleaseReport): void {
    const sup = this.owner
      .entries()
      .find((s) => s.grants?.release?.verification?.id === report.releaseId && s.expiresAt > this.ports.now());
    const grant = sup?.grants?.release;
    const v = grant?.verification;
    if (this.ports.closed() || !this.ports.opts.releaseReportsEnabled || !sup || !grant || !v)
      throw new Error("发布授权不存在或已结束");
    if (!sameReleaseTarget(v, report)) throw new Error("报告的项目、版本或环境与授权不一致");
    const prior = v[report.phase];
    if (prior?.sequence === report.sequence && JSON.stringify(prior) === JSON.stringify(report)) return;
    if (prior && report.sequence <= prior.sequence) throw new Error("报告已过期或序号有冲突");
    if (report.phase === "preflight" && grant.requested) throw new Error("已提交发布，等待独立验收报告");
    if (
      report.phase === "acceptance" &&
      (!grant.requested ||
        grant.requested.runId !== report.runId ||
        grant.requested.artifactSha256 !== report.artifactSha256)
    )
      throw new Error("验收报告必须匹配已提交的流水线运行和工件");
    const verification = { ...v, [report.phase]: structuredClone(report) };
    const preflight = report.phase === "preflight";
    const unmet = unmetReleaseChecks(preflight ? v.preflightChecks : v.acceptanceChecks, report);
    const lastSummary = unmet.length
      ? (preflight ? "发布前检查未通过" : "发布后验收未通过") + "，未通过项为 " + unmet.join("、")
      : preflight ? "发布前检查已通过。尚未提交，需本人另行确认。" : "发布后验收通过。";
    this.owner.commit(sup, { grants: { ...sup.grants, release: { ...grant, verification } }, lastSummary });
  }
}
