"use client";

// What a script can ask for about the device it runs on: a variables panel with the whole list (agent properties and the customer's custom
// fields), what each is, and click-to-insert into the editor (or copy, where there is no editor). It also says, for the shell in use, that
// variables are replaced with plain text before the script runs, with examples that work.
import * as React from "react";
import { toast } from "@/components/ui/use-toast";
import { jfetch } from "@/lib/api";
import { FALLBACK_AGENT_VARIABLES, SHELL_LABEL, envReference, shellExamples, variablesHint, type ScriptShell, type ScriptVariables } from "@/lib/script-variables";

let cached: ScriptVariables | null = null;

function useScriptVariables(): ScriptVariables {
    const [vars, setVars] = React.useState<ScriptVariables>(cached ?? { agent: FALLBACK_AGENT_VARIABLES, customer: [] });
    React.useEffect(() => {
        let stale = false;
        jfetch<ScriptVariables>("/api/scripts/variables")
            .then((r) => {
                cached = r;
                if (!stale) setVars(r);
            })
            .catch(() => undefined);
        return () => { stale = true; };
    }, []);
    return vars;
}

export function ScriptPropertiesHint({ language = "powershell", onInsert, defaultOpen = false }: { language?: ScriptShell; onInsert?: (text: string) => void; defaultOpen?: boolean }) {
    const vars = useScriptVariables();
    const examples = shellExamples(language);

    const use = async (text: string) => {
        if (onInsert) {
            onInsert(text);
            return;
        }
        try {
            await navigator.clipboard.writeText(text);
            toast({ title: "Copied", description: `${text} is on your clipboard. Paste it into the script.` });
        } catch {
            toast({ title: "Could not copy", description: `Type ${text} into the script.`, variant: "destructive" });
        }
    };
    const chip = "rounded-md border border-border/70 bg-muted/40 px-2 py-0.5 text-left font-mono text-foreground hover:bg-accent";

    return (
        <details className="rounded-md border border-border/60 bg-card/40 px-3 py-2 text-xs" open={defaultOpen} data-testid="script-variables">
            <summary className="cursor-pointer select-none text-muted-foreground">Variables: use the device&apos;s details in the script <span className="font-mono">{"{{agent.hostname}}"}</span></summary>
            <div className="mt-2 grid gap-2 text-muted-foreground">
                <p className="rounded border border-border/60 bg-muted/30 px-2 py-1.5 text-foreground" data-testid="variables-hint">{variablesHint(language)}</p>
                <p>
                    The text goes into the script exactly where the variable is, so a line that holds only the variable is just a word to the shell, which runs it as a command. If a name is not known, or the device has no value for it, the script is <strong>not run</strong> and its output says which property was the problem. Values holding quotes, <span className="font-mono">$</span>, brackets or similar are never pasted into the text; read those from the environment variable.
                </p>
                <div>
                    <p className="mb-1 font-medium text-foreground">{SHELL_LABEL[language]} examples</p>
                    <ul className="grid gap-1">
                        {examples.map((x) => (
                            <li key={x.title} className="grid gap-0.5">
                                <span>{x.title}</span>
                                <code className="min-w-0 break-all rounded bg-muted/40 px-1.5 py-0.5 text-foreground">{x.code}</code>
                            </li>
                        ))}
                    </ul>
                </div>
                <div>
                    <p className="mb-1 font-medium text-foreground">Device properties {onInsert ? "(click to insert)" : "(click to copy)"}</p>
                    <ul className="grid gap-1" data-testid="variables-agent">
                        {vars.agent.map((v) => (
                            <li key={v.name} className="grid gap-0.5">
                                <button type="button" title={`Environment variable: ${envReference(language, v.env)}`} onClick={() => void use(v.token)} className={chip} data-testid={`insert-agent-${v.name}`}>
                                    {`agent.${v.name}`}
                                </button>
                                <span className="px-1">{v.description}</span>
                            </li>
                        ))}
                    </ul>
                </div>
                {vars.customer.length > 0 ? (
                    <div>
                        <p className="mb-1 font-medium text-foreground">The customer&apos;s own fields</p>
                        <p className="mb-1">Read a value with characters a shell could act on from <span className="font-mono">{envReference(language, "ADG_CUSTOMER_<FIELD>")}</span>.</p>
                        <ul className="grid gap-1" data-testid="variables-customer">
                            {vars.customer.map((f) => (
                                <li key={f.key} className="grid gap-0.5">
                                    <button type="button" title={`Environment variable: ${envReference(language, f.env)}`} onClick={() => void use(f.token)} className={chip} data-testid={`insert-customer-${f.key}`}>
                                        {`customer.${f.key}`}
                                    </button>
                                    <span className="px-1">{f.label}</span>
                                </li>
                            ))}
                        </ul>
                    </div>
                ) : null}
            </div>
        </details>
    );
}
