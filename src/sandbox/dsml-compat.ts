/** Compatibility for observed DSML actions, routed through the existing sandbox.
 * Only one complete call with a known signature is accepted. Values stay data;
 * this is deliberately not a general XML evaluator or a tool-name dispatcher.
 */
export type DsmlScope = "session" | "meta";
export interface DsmlNormalization {
    response: string;
    method?: string;
    error?: string;
}

/** Remove documentation examples before deciding whether tags are an action. */
function actionText(text: string): string {
    let fence = "";
    return text.split(/\r?\n/).filter(line => {
        const marker = line.match(/^[ \t]{0,3}(`{3,}|~{3,})(.*)$/);
        if (fence) {
            if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = "";
            return false;
        }
        if (/^[ \t]*>/.test(line)) return false;
        if (marker) { fence = marker[1]; return false; }
        return true;
    }).join("\n").replace(/(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g, "")
        .replace(/\[SESSION_DIGEST\][\s\S]*?\[\/SESSION_DIGEST\]/g, "");
}

function fail(reason: string): never { throw new Error(reason); }
function attributes(text: string, allowed: string[]): Map<string, string> {
    const out = new Map<string, string>();
    let rest = text;
    while (rest.trim()) {
        const m = /^\s+([A-Za-z_]\w*)\s*=\s*(["'])([^"']*)\2/.exec(rest);
        if (!m || !allowed.includes(m[1]) || out.has(m[1])) fail("invalid or duplicate attribute");
        out.set(m[1], m[3]); rest = rest.slice(m[0].length);
    }
    return out;
}

// Prevent data containing backticks or end markers from changing CodeAct parsing.
function literal(value: unknown): string {
    return JSON.stringify(value).replace(/`/g, "\\u0060").replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
}

function compile(method: string, p: Map<string, unknown>, scope: DsmlScope): { lang: string; code: string } {
    const only = (...keys: string[]) => { if ([...p.keys()].some(k => !keys.includes(k))) fail("unknown parameter"); };
    const str = (key: string) => { const v = p.get(key); if (typeof v !== "string" || !v.trim()) fail("missing or invalid string parameter"); return v; };
    const js = (code: string) => ({ lang: "typescript", code });
    if (scope === "session" && (method === "onebot.sendText" || method === "telegram.sendText")) {
        only("chatId", "text", "replyTo");
        const chatId = p.get("chatId");
        if (!(typeof chatId === "string" && chatId.trim()) && !(typeof chatId === "number" && Number.isSafeInteger(chatId))) fail("invalid chatId");
        const text = str("text");
        let replyTo = p.get("replyTo");
        if (p.has("replyTo")) {
            if (!(typeof replyTo === "string" && /^\d+$/.test(replyTo)) && !(typeof replyTo === "number" && Number.isSafeInteger(replyTo) && replyTo > 0)) fail("invalid replyTo");
            if (method === "telegram.sendText") {
                replyTo = Number(replyTo);
                if (!Number.isSafeInteger(replyTo) || Number(replyTo) <= 0) fail("invalid Telegram replyTo");
            }
        }
        const args = [literal(chatId), literal(text)];
        if (p.has("replyTo")) args.push(literal({ replyTo }));
        return js(`await ${method}(${args.join(", ")});`);
    }
    if (scope === "session" && (method === "fs.readFile" || method === "fs.exists")) {
        only("path");
        return js(`console.log(await ${method}(${literal(str("path"))}));`);
    }
    if (scope === "session" && method === "bash") {
        only("command");
        const command = str("command");
        // A literal fence in shell data would alter the outer CodeAct grammar.
        if (command.includes("```") || /<end_(?:task|turn)>/.test(command)) fail("ambiguous shell payload");
        return { lang: "bash", code: command };
    }
    if (scope === "meta" && method === "conversations.messages") {
        only("chatId", "limit");
        const args = [literal(str("chatId"))];
        if (p.has("limit")) {
            const limit = p.get("limit");
            if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit <= 0) fail("invalid limit");
            args.push(literal({ limit }));
        }
        return js(`console.log(await conversations.messages(${args.join(", ")}));`);
    }
    return fail("unsupported method in this sandbox");
}

export function normalizeDsmlResponse(response: string, scope: DsmlScope): DsmlNormalization {
    const action = actionText(response);
    const startsAction = /(?:^|\n)[ \t]*[<＜]\/?[|｜]+DSML[|｜]+\s+(?:calls|invoke|parameter|result)\b/i.test(action);
    const pairedAction = /[<＜][|｜]+DSML[|｜]+\s+(calls|invoke)\b[^>＞]*[>＞][\s\S]*?[<＜]\/[|｜]+DSML[|｜]+\s+\1\s*[>＞]/i.test(action);
    if (!startsAction && !pairedAction) return { response };
    try {
        if (response.length > 65_536) fail("response too large");
        // Read protocol tags directly: replacing them with ordinary XML would
        // accidentally accept mixed XML/DSML or reinterpret parameter data.
        let rest = response.trim();
        const tag = (name: string, close = false): string => {
            const match = /^\s*[<＜](\/?)([|｜]{1,2})DSML\2\s+(calls|invoke|parameter|result)([^>＞]*)[>＞]/.exec(rest);
            if (!match || match[1] !== (close ? "/" : "") || match[3] !== name) fail(`expected ${close ? "closing" : "opening"} ${name} tag`);
            rest = rest.slice(match[0].length);
            if (close && match[4].trim()) fail("attributes on closing tag");
            return match[4];
        };
        if (tag("calls").trim()) fail("attributes on calls tag");
        const attrs = attributes(tag("invoke"), ["name"]);
        const method = attrs.get("name");
        if (!method || !/^[A-Za-z_]\w*(?:\.\w+)*$/.test(method)) fail("invalid method name");
        const p = new Map<string, unknown>();
        while (!/^\s*[<＜]\/[|｜]{1,2}DSML[|｜]{1,2}\s+invoke\b/.test(rest)) {
            if (p.size >= 8) fail("too many parameters");
            const a = attributes(tag("parameter"), ["name", "string"]);
            const name = a.get("name");
            if (!name || p.has(name)) fail("missing or duplicate parameter name");
            const boundary = rest.search(/[<＜]\/?[|｜]+DSML/i);
            if (boundary < 0) fail("unclosed parameter");
            const raw = rest.slice(0, boundary);
            if (/<\/?(?:calls|invoke|parameter|result)\b/i.test(raw)) fail("mixed XML parameter structure");
            rest = rest.slice(boundary);
            tag("parameter", true);
            const type = a.get("string");
            if (type !== undefined && type !== "true" && type !== "false") fail("invalid string attribute");
            let value: unknown = raw;
            if (type === "false") {
                try { value = JSON.parse(raw); } catch { fail("invalid JSON parameter"); }
            }
            p.set(name, value);
        }
        tag("invoke", true);
        tag("calls", true);
        if (!/^\s*(?:<end_task>|<end_turn>)?\s*$/.test(rest)) fail("extra text or additional calls");
        const block = compile(method, p, scope);
        return { response: `\`\`\`${block.lang}\n${block.code}\n\`\`\``, method };
    } catch (error) {
        return { response, error: `DSML compatibility: ${error instanceof Error ? error.message : "invalid structure"}` };
    }
}
