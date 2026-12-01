// lib/script-variables.ts
//
// Script variables ({{agent.hostname}}, {{customer.<field>}}) are replaced with plain TEXT before a script is sent, so what a shell
// sees is the text, not a variable. These helpers hold what the editor tells people about that.

export type ScriptShell = "powershell" | "bash" | "cmd";

export type AgentVariable = { name: string; token: string; env: string; description: string };
export type CustomerVariable = { key: string; token: string; env: string; label: string; type: string };
export type ScriptVariables = { agent: AgentVariable[]; customer: CustomerVariable[] };

/** Shown when the server's list cannot be read (for example without the right to see scripts). Same names as the server's list. */
export const FALLBACK_AGENT_VARIABLES: AgentVariable[] = (
    [
        ["hostname", "The device's host name"],
        ["name", "The device's display name (its alias, or its host name)"],
        ["customer", "The customer's name"],
        ["site", "The site's name"],
        ["os", "windows or linux"],
        ["osname", "The operating system as the device reports it"],
        ["user", "The user last seen signed in"],
        ["tags", "The device's tags, separated by commas"],
        ["version", "The agent's version"],
        ["status", "online or offline, as last known"],
        ["id", "The device's id in ADG RMM"],
        ["uuid", "The agent's id"],
        ["customer_id", "The customer's id"],
        ["site_id", "The site's id"],
    ] as Array<[string, string]>
).map(([name, description]) => ({ name, token: `{{agent.${name}}}`, env: `ADG_AGENT_${name.toUpperCase()}`, description }));

export const SHELL_LABEL: Record<ScriptShell, string> = { powershell: "PowerShell", bash: "bash", cmd: "cmd" };

/** The environment variable of a property, written the way the shell reads it. */
export function envReference(shell: ScriptShell, env: string): string {
    return shell === "powershell" ? "$env:" + env : shell === "bash" ? "$" + env : "%" + env + "%";
}

/** How to use a variable in each shell: quoted text, or the environment variable. Three short examples each. */
export function shellExamples(shell: ScriptShell, name = "hostname"): Array<{ title: string; code: string }> {
    const token = `{{agent.${name}}}`;
    const env = `ADG_AGENT_${name.toUpperCase()}`;
    const ref = envReference(shell, env);
    if (shell === "powershell") {
        return [
            { title: "Print it", code: `Write-Output "${token}"` },
            { title: "Read the environment variable", code: `Write-Output ${ref}` },
            { title: "Use it in a command", code: `Test-Connection -ComputerName ${ref} -Count 1` },
        ];
    }
    if (shell === "bash") {
        return [
            { title: "Print it", code: `echo "${token}"` },
            { title: "Read the environment variable", code: `echo "${ref}"` },
            { title: "Use it in a command", code: `ping -c 1 "${ref}"` },
        ];
    }
    return [
        { title: "Print it", code: `echo ${token}` },
        { title: "Read the environment variable", code: `echo ${ref}` },
        { title: "Use it in a command", code: `ping -n 1 ${ref}` },
    ];
}

/** The one-sentence rule, with the right example for the shell. */
export function variablesHint(shell: ScriptShell): string {
    const first = shellExamples(shell)[0].code;
    const ref = envReference(shell, "ADG_AGENT_HOSTNAME");
    return `Variables are replaced with text before the script runs. In ${SHELL_LABEL[shell]} use ${first} or read ${ref}.`;
}

const ONLY_A_VARIABLE = /^\s*\{\{\s*(?:agent|customer)\.[A-Za-z0-9_]+\s*\}\}\s*$/;

/** The 1-based numbers of lines that hold nothing but a variable: they become a bare word that the shell runs as a command. */
export function bareVariableLines(text: string): Array<{ line: number; token: string }> {
    const out: Array<{ line: number; token: string }> = [];
    String(text ?? "")
        .split(/\r?\n/)
        .forEach((l, i) => {
            if (ONLY_A_VARIABLE.test(l)) out.push({ line: i + 1, token: l.trim() });
        });
    return out;
}
