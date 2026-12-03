'use client';

import { CopyBlock } from '@/components/connect/copy-block';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { ShieldAlert } from 'lucide-react';

/**
 * How to wire the Tently MCP server into a coding agent — without the key ever
 * landing in a file the team commits or in shell history. The key lives in the
 * developer's environment (`TENTLY_API_KEY`, set in their shell profile); the
 * agent config only holds a reference the agent expands when it starts the
 * server (`${TENTLY_API_KEY}` in Claude Code's `.mcp.json`,
 * `${env:TENTLY_API_KEY}` in Cursor's `.cursor/mcp.json`).
 *
 * `npx @tently/mcp init --api-key <value>` writes `<value>` verbatim into the
 * config's `env`, so the one-liners pass the *reference*, single-quoted so the
 * shell doesn't expand it (the client's `buildServerEntry`, tently-team/tently-mcp).
 */

/** The API origin the client uses when `TENTLY_API_URL` is unset. */
export const DEFAULT_API_URL = 'https://api.tently.dev';

/**
 * The references each agent expands from the environment when it starts the
 * server — literal `${…}` text for the agent, not JavaScript interpolation.
 */
export const CLAUDE_KEY_REF = '${TENTLY_API_KEY}';
export const CURSOR_KEY_REF = '${env:TENTLY_API_KEY}';

/** Placeholder shown until a key has just been created on this page. */
export const KEY_PLACEHOLDER = 'YOUR_TENTLY_API_KEY';

export type AgentId = 'claude' | 'cursor' | 'other';

export interface AgentSetup {
  label: string;
  /** The `init` one-liner, when the client can configure this agent itself. */
  init: string | null;
  /** Where the config lives. */
  configPath: string;
  config: string;
}

/** The line to put in a shell profile. The only snippet that carries the raw key. */
export function profileSnippet(apiKey: string, apiUrl: string): string {
  const lines = [
    '# ~/.zshrc or ~/.bashrc — your profile, not a file in the repo',
    `export TENTLY_API_KEY="${apiKey}"`,
  ];
  if (apiUrl !== DEFAULT_API_URL) lines.push(`export TENTLY_API_URL="${apiUrl}"`);
  return lines.join('\n');
}

/** The MCP server entry for a JSON config, with the key as a reference. */
function serverJson(keyRef: string, apiUrl: string): string {
  const env: Record<string, string> = { TENTLY_API_KEY: keyRef };
  if (apiUrl !== DEFAULT_API_URL) env.TENTLY_API_URL = apiUrl;
  return JSON.stringify(
    { mcpServers: { tently: { command: 'npx', args: ['-y', '@tently/mcp', 'mcp'], env } } },
    null,
    2,
  );
}

/** The per-agent setup. None of it contains a key — only references to the variable. */
export function agentSetups(apiUrl: string): Record<AgentId, AgentSetup> {
  const urlFlag = apiUrl === DEFAULT_API_URL ? '' : ` --api-url ${apiUrl}`;
  const tomlEnv = apiUrl === DEFAULT_API_URL ? '' : `\nenv = { TENTLY_API_URL = "${apiUrl}" }`;
  return {
    claude: {
      label: 'Claude Code',
      init: `npx @tently/mcp init --agent claude --api-key '${CLAUDE_KEY_REF}'${urlFlag}`,
      configPath: '.mcp.json',
      config: serverJson(CLAUDE_KEY_REF, apiUrl),
    },
    cursor: {
      label: 'Cursor',
      init: `npx @tently/mcp init --agent cursor --api-key '${CURSOR_KEY_REF}'${urlFlag}`,
      configPath: '.cursor/mcp.json',
      config: serverJson(CURSOR_KEY_REF, apiUrl),
    },
    other: {
      label: 'Other agents',
      init: null,
      configPath: '~/.codex/config.toml',
      config: `[mcp_servers.tently]\ncommand = "npx"\nargs = ["-y", "@tently/mcp", "mcp"]\n# Passes TENTLY_API_KEY through from your environment.\nenv_vars = ["TENTLY_API_KEY"]${tomlEnv}`,
    },
  };
}

export function SetupGuide({ apiUrl, apiKey }: { apiUrl: string; apiKey: string | null }) {
  const setups = agentSetups(apiUrl);
  const fresh = apiKey !== null;

  return (
    <section className="mt-10 space-y-3">
      <div>
        <h2 className="text-sm font-semibold text-foreground">Set up the MCP server</h2>
        <p className="mt-0.5 text-[13px] text-muted-foreground">
          The server runs alongside your coding agent and checks your team’s decisions before it
          writes code. A key can only search the workspace’s approved decisions; it can’t change
          anything.
        </p>
      </div>

      <div className="space-y-6 rounded-xl border border-border bg-surface p-5">
        <div className="space-y-2">
          <h3 className="text-[13px] font-medium text-foreground">
            1. Keep the key in your environment
          </h3>
          <p className="text-[13px] text-muted-foreground">
            Add this to your shell profile (or load it from your secret manager), then open a new
            terminal and restart your editor. Paste it into the file rather than running it, so the
            key stays out of your shell history.{' '}
            {fresh ? 'It’s filled in with the key you just created.' : null}
          </p>
          <CopyBlock
            code={profileSnippet(apiKey ?? KEY_PLACEHOLDER, apiUrl)}
            aria-label="Shell profile lines"
          />
        </div>

        <div className="space-y-3 border-t border-border pt-6">
          <h3 className="text-[13px] font-medium text-foreground">2. Add Tently to your agent</h3>
          <Tabs defaultValue="claude">
            <TabsList aria-label="Coding agent">
              {(Object.keys(setups) as AgentId[]).map((id) => (
                <TabsTrigger key={id} value={id}>
                  {setups[id].label}
                </TabsTrigger>
              ))}
            </TabsList>
            {(Object.keys(setups) as AgentId[]).map((id) => (
              <TabsContent key={id} value={id} className="space-y-3">
                <AgentSteps id={id} setup={setups[id]} />
              </TabsContent>
            ))}
          </Tabs>
        </div>

        <div className="flex items-start gap-2.5 rounded-lg border border-critical/30 bg-critical-soft/40 px-3.5 py-3">
          <ShieldAlert className="mt-0.5 size-4 shrink-0 text-critical" />
          <p className="text-[13px] text-muted-foreground">
            <span className="font-medium text-foreground">Never commit your key.</span>{' '}
            <span className="readout">.mcp.json</span> and{' '}
            <span className="readout">.cursor/mcp.json</span> are usually committed so the team
            shares one setup, so they should only hold the{' '}
            <span className="readout">TENTLY_API_KEY</span> reference above. If a key ends up in
            git, revoke it here and create a new one.
          </p>
        </div>

        <div className="space-y-2 border-t border-border pt-6">
          <h3 className="text-[13px] font-medium text-foreground">What the agent gets</h3>
          <ul className="space-y-1.5 text-[13px] text-muted-foreground">
            <li className="flex flex-col gap-0.5 sm:flex-row sm:gap-2">
              <span className="readout shrink-0 text-foreground">search_decisions</span>
              <span>
                The decisions that apply to the code it’s about to change, and whether breaking each
                one fails review or just earns a note.
              </span>
            </li>
            <li className="flex flex-col gap-0.5 sm:flex-row sm:gap-2">
              <span className="readout shrink-0 text-foreground">query_impact_zone</span>
              <span>
                The blast radius of a symbol (its callers and dependents), from a code graph built
                on your machine. Your source never leaves it.
              </span>
            </li>
          </ul>
        </div>
      </div>
    </section>
  );
}

function AgentSteps({ id, setup }: { id: AgentId; setup: AgentSetup }) {
  if (id === 'other') {
    return (
      <>
        <p className="text-[13px] text-muted-foreground">
          Any agent that starts MCP servers over stdio can run{' '}
          <span className="readout text-foreground">npx -y @tently/mcp mcp</span> with{' '}
          <span className="readout">TENTLY_API_KEY</span> in its environment. Keep that in your
          user-level config, not the repo. For Codex, in{' '}
          <span className="readout">{setup.configPath}</span>:
        </p>
        <CopyBlock code={setup.config} wrap aria-label="Codex MCP configuration" />
      </>
    );
  }
  return (
    <>
      {setup.init ? (
        <div className="space-y-2">
          <p className="text-[13px] text-muted-foreground">
            Run this from your repo root. Keep the single quotes: they write the reference into{' '}
            <span className="readout">{setup.configPath}</span>, not your key, and {setup.label}{' '}
            fills it in from your environment when it starts the server. It also installs a small
            skill that tells the agent when to check decisions.
          </p>
          <CopyBlock code={setup.init} aria-label={`${setup.label} init command`} />
        </div>
      ) : null}
      <div className="space-y-2">
        <p className="text-[13px] text-muted-foreground">
          Or add it to <span className="readout">{setup.configPath}</span> by hand:
        </p>
        <CopyBlock code={setup.config} wrap aria-label={`${setup.label} MCP configuration`} />
        {id === 'cursor' ? (
          <p className="text-[12px] text-faint">
            Cursor reads the variable from the environment it started in. If it doesn’t see it, quit
            Cursor and start it from a terminal.
          </p>
        ) : null}
      </div>
    </>
  );
}
