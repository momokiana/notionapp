import { randomUUID } from "node:crypto";
import type { ReleaseCheckRequirement, ReleaseReport, ReleaseTarget, ReleaseVerification } from "@xiaoaixiaoai/protocol";

const MAX_CHECKS = 20;
const CHECK_ID = /^[a-z][a-z0-9._-]{0,47}$/;
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("发布记录必须是对象");
  return value as Record<string, unknown>;
}

function releaseTarget(value: Record<string, unknown>): ReleaseTarget {
  const read = (key: string) => {
    const field = value[key];
    if (typeof field !== "string" || !field.trim() || field.length > 80 || /[\p{Cc}\p{Cf}]/u.test(field)) {
      throw new Error("请提供具体的项目、版本和发布环境");
    }
    return field.trim();
  };
  const version = read("version");
  if (!/^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(version) || /^(latest|current)$/i.test(version)) {
    throw new Error("发布授权必须绑定一个具体版本");
  }
  return { project: read("project"), version, environment: read("environment") };
}

function parseChecks<T extends { id: string }>(raw: unknown, parse: (check: Record<string, unknown>, id: string) => T): T[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > MAX_CHECKS) throw new Error("需要 1 至 20 项程序校验");
  const ids = new Set<string>();
  return raw.map((entry) => {
    const check = record(entry);
    const id = check.id;
    if (typeof id !== "string" || !CHECK_ID.test(id) || ids.has(id)) throw new Error("检查项需要唯一且有效的 ID");
    ids.add(id);
    return parse(check, id);
  });
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function newReleaseVerification(value: Record<string, unknown>): ReleaseVerification {
  const parseRequirements = (raw: unknown) => parseChecks<ReleaseCheckRequirement>(raw, (check, id) => {
    if (check.testCount === undefined) return { id };
    if (!count(check.testCount) || check.testCount === 0) throw new Error("预期测试总数必须是正整数");
    return { id, testCount: check.testCount };
  });
  const preflightChecks = parseRequirements(value.preflight_checks);
  const acceptanceChecks = parseRequirements(value.acceptance_checks);
  if (preflightChecks.some(({ id }) => id === "deployment") || !acceptanceChecks.some(({ id }) => id === "deployment")) {
    throw new Error("部署成功（deployment）必须由发布后的报告验证");
  }
  return {
    id: randomUUID(),
    ...releaseTarget(value),
    preflightChecks,
    acceptanceChecks,
  };
}

export function parseReleaseReport(raw: unknown): ReleaseReport {
  const report = record(raw);
  const { releaseId, phase, runId, artifactSha256, sequence } = report;
  if (typeof releaseId !== "string" || !UUID.test(releaseId)) throw new Error("发布授权 ID 无效");
  if (phase !== "preflight" && phase !== "acceptance") throw new Error("发布报告阶段无效");
  if (typeof runId !== "string" || !RUN_ID.test(runId)) throw new Error("流水线运行 ID 无效");
  if (typeof artifactSha256 !== "string" || !SHA256.test(artifactSha256)) throw new Error("需要候选工件的 SHA-256");
  if (!count(sequence) || sequence === 0) throw new Error("报告序号必须是正整数");
  const checks = parseChecks<ReleaseReport["checks"][number]>(report.checks, (check, id) => {
    const { ok, passedTests, totalTests } = check;
    if (typeof ok !== "boolean") throw new Error("检查结果必须明确通过或失败");
    if (passedTests === undefined && totalTests === undefined) return { id, ok };
    if (!count(passedTests) || !count(totalTests) || totalTests === 0 || passedTests > totalTests ||
        (ok && passedTests !== totalTests)) throw new Error("测试结果与通过数不一致");
    return { id, ok, passedTests, totalTests };
  });
  return { ...releaseTarget(report), releaseId, phase, runId, artifactSha256, sequence, checks };
}

export function sameReleaseTarget(left: ReleaseTarget, right: ReleaseTarget): boolean {
  return left.project === right.project && left.version === right.version && left.environment === right.environment;
}

export function unmetReleaseChecks(checks: ReleaseCheckRequirement[], report: ReleaseReport): string[] {
  return checks.filter(({ id, testCount }) => {
    const check = report.checks.find((item) => item.id === id);
    return !check?.ok || (testCount !== undefined && (check.totalTests !== testCount || check.passedTests !== testCount));
  }).map(({ id }) => id);
}

export function describeReleaseChecks(checks: ReleaseCheckRequirement[]): string {
  return checks.map(({ id, testCount }) => testCount === undefined ? id : `${id}（${testCount}/${testCount} 项）`).join("、");
}
