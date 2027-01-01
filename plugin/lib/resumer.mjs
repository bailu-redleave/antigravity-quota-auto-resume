import { execFile } from 'node:child_process';
import { basename } from 'node:path';

function resolveAgentApiInvocation(subArgs) {
  const exe = process.env.ANTIGRAVITY_AGENTAPI_EXE;
  if (exe) {
    const base = basename(exe).toLowerCase();
    if (base.startsWith('agentapi')) {
      return { bin: exe, args: subArgs, useShell: /\.(cmd|bat)$/i.test(exe) };
    }
    // ANTIGRAVITY_AGENTAPI_EXE points to language_server(.exe), which requires `agentapi` as argv[1]
    return { bin: exe, args: ['agentapi', ...subArgs], useShell: false };
  }
  const fallbackBin = process.platform === 'win32' ? 'agentapi.bat' : 'agentapi';
  return { bin: fallbackBin, args: subArgs, useShell: process.platform === 'win32' };
}

function runAgentApi(subArgs, timeoutMs = 15000) {
  const { bin, args, useShell } = resolveAgentApiInvocation(subArgs);
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      {
        timeout: timeoutMs,
        windowsHide: true,
        shell: useShell,
        maxBuffer: 2 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        const outStr = String(stdout || '').trim();
        const errStr = String(stderr || '').trim();
        let parsed = null;
        try {
          if (outStr) parsed = JSON.parse(outStr);
        } catch {}

        const apiError = parsed?.error || (error ? errStr || outStr || error.message : null);
        if (error || apiError) {
          return resolve({
            ok: false,
            error: String(apiError || 'agentapi failed'),
            stdout: outStr,
            stderr: errStr,
            parsed,
          });
        }
        return resolve({
          ok: true,
          error: null,
          stdout: outStr,
          stderr: errStr,
          parsed,
        });
      }
    );
  });
}

export function buildResumeMessage(task, quotaEval) {
  const basePrompt = String(task?.resumePrompt || '').trim();
  const p5 = quotaEval?.pct5h !== null && quotaEval?.pct5h !== undefined ? `${quotaEval.pct5h}%` : 'N/A';
  const pw = quotaEval?.pctWeekly !== null && quotaEval?.pctWeekly !== undefined ? `${quotaEval.pctWeekly}%` : 'N/A';
  const grp = quotaEval?.groupName || task?.modelGroup || 'auto';
  const nextCount = (task?.resumeCount || 0) + 1;
  const maxCount = task?.maxResumes || 10;

  return `[Quota Auto-Resume #${nextCount}/${maxCount} | ${grp} 5h=${p5}, weekly=${pw}]\n${basePrompt}`;
}

export async function wakeConversation(conversationId, message, options = {}) {
  const mode = options.resumeMode || 'auto'; // 'auto' | 'as-user-only' | 'agent-message'
  const resumeModel = String(options.resumeModel || '').trim();

  const tryAsUser = async () => {
    const args = ['send-message', '--as-user'];
    if (resumeModel) {
      args.push(`--model=${resumeModel}`);
    }
    args.push(conversationId, message);
    const res = await runAgentApi(args);
    return { ...res, method: 'as-user' };
  };

  const tryAgentMessage = async () => {
    const args = ['send-message', '--title=Quota Auto-Resume', conversationId, message];
    const res = await runAgentApi(args);
    return { ...res, method: 'agent-message' };
  };

  if (mode === 'agent-message') {
    return await tryAgentMessage();
  }

  if (mode === 'as-user-only') {
    return await tryAsUser();
  }

  // 'auto': prefer --as-user (directly resumes as a user turn in any regular interactive conversation),
  // and fall back to async agent message if --as-user is rejected by policy/context.
  const first = await tryAsUser();
  if (first.ok) return first;

  const fallback = await tryAgentMessage();
  if (fallback.ok) {
    return {
      ...fallback,
      fallbackFrom: first.error,
    };
  }

  return {
    ok: false,
    method: 'auto',
    error: `--as-user 失败: ${first.error}; 回退 agent-message 亦失败: ${fallback.error}`,
  };
}
