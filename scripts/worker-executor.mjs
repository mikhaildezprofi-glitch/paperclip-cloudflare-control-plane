#!/usr/bin/env node
import { spawn } from "node:child_process";

const API_BASE = (process.env.PAPERCLIP_API_BASE_URL || "").replace(/\/$/, "");
const TOKEN = process.env.PAPERCLIP_AGENT_TOKEN || "";
const EXPECTED_REPOSITORY = process.env.PAPERCLIP_EXECUTOR_REPOSITORY || "";
const EXPECTED_REF = process.env.PAPERCLIP_EXECUTOR_REF || "feature/autonomous-project-hub";

function fail(message) {
  console.error(message);
  process.exitCode = 1;
}

if (!/^https:\/\//.test(API_BASE) || !/^[a-f0-9]{64}$/.test(TOKEN)) {
  fail("Executor configuration is incomplete; require HTTPS API URL and a 64-character agent token.");
} else if (!EXPECTED_REPOSITORY || process.env.GITHUB_REPOSITORY !== EXPECTED_REPOSITORY) {
  fail("Executor repository allowlist mismatch.");
} else if (process.env.GITHUB_REF_NAME !== EXPECTED_REF) {
  fail("Executor ref allowlist mismatch.");
} else {
  const headers = { authorization: `Bearer ${TOKEN}`, accept: "application/json" };
  async function api(path, options = {}) {
    const response = await fetch(API_BASE + path, {
      ...options,
      headers: { ...headers, ...(options.headers || {}) },
      signal: AbortSignal.timeout(15000)
    });
    const text = await response.text();
    let body = {};
    try { body = text ? JSON.parse(text) : {}; } catch { throw new Error("Paperclip API returned invalid JSON."); }
    if (!response.ok) throw new Error(`Paperclip API ${response.status}: ${String(body.error || "request_failed")}`);
    return body;
  }

  const { task } = await api("/agent/task");
  if (!task) {
    console.log("No task is currently assigned to this executor.");
  } else {
    const leaseToken = String(task.lease_token || "");
    if (!/^[0-9a-f-]{36}$/i.test(leaseToken)) throw new Error("Assigned task did not include a valid lease token.");
    console.log(`Claimed assigned task ${task.id}; task content is treated as untrusted data.`);
    let heartbeatBusy = false;
    let leaseLost = false;
    const heartbeat = setInterval(async () => {
      if (heartbeatBusy || leaseLost) return;
      heartbeatBusy = true;
      try {
        const result = await api("/agent/heartbeat", { method: "POST", headers: { "x-paperclip-lease-token": leaseToken } });
        if (result.alive !== true || result.task_active !== true) leaseLost = true;
      } catch {
        leaseLost = true;
        console.error("Heartbeat failed; stopping execution to avoid reporting after lease loss.");
      } finally {
        heartbeatBusy = false;
      }
    }, 60000);

    const runFixed = (command, args, timeoutMs = 8 * 60 * 1000) => new Promise((resolve, reject) => {
      if (leaseLost) return reject(new Error("lease_lost"));
      console.log(`RUN ${command} ${args.join(" ")}`);
      const { PAPERCLIP_AGENT_TOKEN: _agentToken, ...childEnv } = process.env;
      const child = spawn(command, args, { shell: false, stdio: ["ignore", "pipe", "pipe"], env: childEnv });
      let output = "";
      let timedOut = false;
      const append = chunk => { output = (output + chunk.toString()).slice(-12000); };
      child.stdout.on("data", append);
      child.stderr.on("data", append);
      const timeout = setTimeout(() => { timedOut = true; child.kill("SIGTERM"); }, timeoutMs);
      const leaseWatch = setInterval(() => { if (leaseLost) child.kill("SIGTERM"); }, 1000);
      child.on("error", error => { clearTimeout(timeout); clearInterval(leaseWatch); reject(error); });
      child.on("close", code => {
        clearTimeout(timeout);
        clearInterval(leaseWatch);
        resolve({ command: [command, ...args], exit_code: timedOut ? 124 : (code ?? 1), timed_out: timedOut, output });
      });
    });

    let result;
    try {
      const taskTitle = String(task.title || "");
      const profile = /^\[repo-check\]/i.test(taskTitle)
        ? "repo-check"
        : /^\[repo-inspect\]/i.test(taskTitle)
          ? "repo-inspect"
          : null;
      if (!profile) throw new Error("unsupported_profile: title must start with [repo-check] or [repo-inspect].");
      const commit = await runFixed("git", ["rev-parse", "HEAD"], 15000);
      if (commit.exit_code !== 0) throw new Error("commit_sha_unavailable");
      const commitSha = commit.output.trim().split(/\s+/).at(-1);
      if (!/^[a-f0-9]{40}$/i.test(commitSha)) throw new Error("commit_sha_invalid");

      if (profile === "repo-check") {
        const install = await runFixed("pnpm", ["install", "--frozen-lockfile"]);
        if (install.exit_code !== 0) {
          const error = new Error("dependency_install_failed");
          error.output = install.output;
          error.timed_out = install.timed_out;
          throw error;
        }
        const checks = await runFixed("pnpm", ["run", "check"]);
        if (checks.exit_code !== 0) {
          const error = new Error("repository_checks_failed");
          error.output = checks.output;
          error.timed_out = checks.timed_out;
          throw error;
        }
        if (leaseLost) throw new Error("lease_lost");
        result = { status: "succeeded", summary: JSON.stringify({
          profile,
          repository: EXPECTED_REPOSITORY,
          ref: EXPECTED_REF,
          commit_sha: commitSha,
          commands: [commit, install, checks].map(({ command, exit_code }) => ({ command, exit_code })),
          output_tail: [install.output, checks.output].join("\n").slice(-3000)
        }) };
      } else {
        const branch = await runFixed("git", ["branch", "--show-current"], 15000);
        const status = await runFixed("git", ["status", "--short"], 15000);
        const recent = await runFixed("git", ["log", "-5", "--oneline", "--decorate=no"], 15000);
        const files = await runFixed("git", ["ls-files"], 15000);
        const diff = await runFixed("git", ["diff", "--stat"], 15000);
        const inspection = [branch, status, recent, files, diff];
        const failedCommand = inspection.find(item => item.exit_code !== 0);
        if (failedCommand) {
          const error = new Error("repository_inspection_failed");
          error.output = failedCommand.output;
          error.timed_out = failedCommand.timed_out;
          throw error;
        }
        if (leaseLost) throw new Error("lease_lost");
        result = { status: "succeeded", summary: JSON.stringify({
          profile,
          repository: EXPECTED_REPOSITORY,
          ref: EXPECTED_REF,
          commit_sha: commitSha,
          branch: branch.output.trim().slice(0, 200),
          working_tree_status: status.output.slice(-400),
          recent_commits: recent.output.slice(-800),
          tracked_files_tail: files.output.slice(-1600),
          diff_stat: diff.output.slice(-400),
          commands: [commit, ...inspection].map(({ command, exit_code }) => ({ command, exit_code }))
        }) };
      }
    } catch (error) {
      const failureEvidence = String(error?.message || error) + "\n" + String(error?.output || "");
      const transientFailure = error?.timed_out === true || /\b(ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|ENOTFOUND|EHOSTUNREACH|429|502|503|504)\b|socket hang up|temporary failure|network (connection|request) (failed|error)|rate limit/i.test(failureEvidence);
      result = { status: "failed", failure_class: transientFailure ? "transient" : "permanent", summary: JSON.stringify({
        profile: "repo-check",
        repository: EXPECTED_REPOSITORY,
        ref: EXPECTED_REF,
        error: String(error?.message || error).slice(0, 500),
        failure_class: transientFailure ? "transient" : "permanent",
        evidence: "No success is reported unless the fixed checks actually ran and passed."
      }) };
    } finally {
      clearInterval(heartbeat);
    }

    if (leaseLost) {
      fail("Lease lost; completion was not submitted.");
    } else {
      await api(`/agent/tasks/${encodeURIComponent(task.id)}/complete`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-paperclip-lease-token": leaseToken },
        body: JSON.stringify(result)
      });
      console.log(`Task ${task.id} completed with status ${result.status}.`);
      if (result.status !== "succeeded") process.exitCode = 1;
    }
  }
}
