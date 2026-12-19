/** Compatibility for observed DSML actions, routed through the existing sandbox.
 * One DSML call, optionally paired with a literal native send, is accepted. Values stay data;
 * this is deliberately not a general XML evaluator or a tool-name dispatcher.
 */
import ts from "typescript";

export type DsmlScope = "session" | "meta";
export const DSML_ACTION = /[<＜]\/?[|｜]+\s*DSML[|｜]+\s*(?:calls|invoke|parameter|result)\b/i;
export interface DsmlNormalization {
    response: string;
    method?: string;
    error?: string;
    actionCount?: number;
    deduplicatedActions?: number;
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

function compile(method: string, p: Map<string, unknown>, scope: DsmlScope): { lang: string; code: string; sendKey?: string } {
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
        return { ...js(`await ${method}(${args.join(", ")});`), sendKey: literal([method, String(chatId), text, replyTo === undefined ? null : String(replyTo)]) };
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

/** Parse, never evaluate, the native half of a mixed send. No variables, spreads,
 * getters, extra statements or computed expressions may acquire side effects.
 */
function nativeSend(code: string, scope: DsmlScope) {
    const source = ts.createSourceFile("mixed.js", code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    const statement = source.statements[0];
    if ((source as ts.SourceFile & { parseDiagnostics: readonly unknown[] }).parseDiagnostics.length
        || source.statements.length !== 1 || !ts.isExpressionStatement(statement)
        || !ts.isAwaitExpression(statement.expression)) fail("mixed native code must be one awaited literal send");
    const expr = statement.expression.expression;
    if (!ts.isCallExpression(expr) || expr.questionDotToken || expr.typeArguments
        || !ts.isPropertyAccessExpression(expr.expression) || expr.expression.questionDotToken
        || !ts.isIdentifier(expr.expression.expression)) fail("unsupported mixed native call");
    const method = `${expr.expression.expression.text}.${expr.expression.name.text}`;
    if (!/^(onebot|telegram)\.sendText$/.test(method) || expr.arguments.length < 2 || expr.arguments.length > 3) fail("mixed code supports literal sendText only");
    const value = (n: ts.Expression): string | number => {
        if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return n.text;
        if (ts.isNumericLiteral(n)) return Number(n.text);
        if (ts.isPrefixUnaryExpression(n) && n.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(n.operand)) return -Number(n.operand.text);
        return fail("non-literal mixed send argument");
    };
    const p = new Map<string, unknown>([["chatId", value(expr.arguments[0])], ["text", value(expr.arguments[1])]]);
    const opts = expr.arguments[2];
    if (opts) {
        if (!ts.isObjectLiteralExpression(opts) || opts.properties.length !== 1) fail("unsupported mixed send options");
        const property = opts.properties[0];
        if (!ts.isPropertyAssignment(property) || !(ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))
            || property.name.text !== "replyTo") fail("unsupported mixed send options");
        p.set("replyTo", value(property.initializer));
    }
    return { method, ...compile(method, p, scope) };
}

export function normalizeDsmlResponse(response: string, scope: DsmlScope): DsmlNormalization {
    const action = actionText(response);
    const startsAction = /(?:^|\n)[ \t]*[<＜]\/?[|｜]+DSML[|｜]+\s+(?:calls|invoke|parameter|result)\b/i.test(action);
    const pairedAction = /[<＜][|｜]+DSML[|｜]+\s+(calls|invoke)\b[^>＞]*[>＞][\s\S]*?[<＜]\/[|｜]+DSML[|｜]+\s+\1\s*[>＞]/i.test(action);
    // A malformed inline tag after a native fence would disappear when the runner
    // trims to its first code block. Validate the whole pair before executing either.
    const mixed = /(?:`{3,}|~{3,})/.test(response) && DSML_ACTION.test(action);
    if (!startsAction && !pairedAction && !mixed) return { response };
    try {
        if (response.length > 65_536) fail("response too large");
        // Read protocol tags directly: replacing them with ordinary XML would
        // accidentally accept mixed XML/DSML or reinterpret parameter data.
        let rest = response.trim();
        let native: ReturnType<typeof nativeSend> | undefined;
        let nativeFirst = false;
        // Only simple prose may precede this explicit fence; protocol/result
        // markup and quoted examples cannot masquerade as a second action.
        const prefix = /^([^`~<＜]*?)```(?:javascript|typescript|js|ts)[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*(?:\r?\n|$)/.exec(rest);
        if (prefix) {
            native = nativeSend(prefix[2], scope); nativeFirst = true;
            rest = rest.slice(prefix[0].length);
        }
        const tag = (name: string, close = false): string => {
            const match = /^\s*[<＜](\/?)([|｜]{1,2})DSML\2\s+(calls|invoke|parameter|result)([^>＞]*)[>＞]/.exec(rest);
            if (!match || match[1] !== (close ? "/" : "") || match[3] !== name) fail(`expected ${close ? "closing" : "opening"} ${name} tag`);
            rest = rest.slice(match[0].length);
            if (close && match[4].trim()) fail("attributes on closing tag");
            return match[4];
        };
        if (tag("calls").trim()) fail("attributes on calls tag");
        // Observed typo: two adjacent root openers, then one invoke and one
        // root closer. Collapse just this redundant opener, not nested calls.
        if (/^\s*[<＜][|｜]{1,2}DSML[|｜]{1,2}\s+calls\b/.test(rest)) {
            if (tag("calls").trim()) fail("attributes on duplicate calls tag");
        }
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
        const suffix = /^\s*```(?:javascript|typescript|js|ts)[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*(?=\r?\n|$)/.exec(rest);
        if (suffix) {
            if (native) fail("more than one native block");
            native = nativeSend(suffix[1], scope);
            rest = rest.slice(suffix[0].length);
        }
        if (!/^\s*(?:<end_task>|<end_turn>)?\s*$/.test(rest)) fail("extra text or additional calls");
        const block = compile(method, p, scope);
        if (native) {
            if (!block.sendKey) fail("mixed DSML must be a sendText call");
            const duplicate = native.sendKey === block.sendKey;
            const ordered = nativeFirst ? [native, block] : [block, native];
            const code = (duplicate ? [ordered[0]] : ordered).map(b => b.code).join("\n");
            return { response: `\`\`\`typescript\n${code}\n\`\`\``, method: native.method === method ? method : `${nativeFirst ? native.method : method}+${nativeFirst ? method : native.method}`,
                actionCount: duplicate ? 1 : 2, deduplicatedActions: duplicate ? 1 : 0 };
        }
        return { response: `\`\`\`${block.lang}\n${block.code}\n\`\`\``, method, actionCount: 1, deduplicatedActions: 0 };
    } catch (error) {
        return { response, error: `DSML compatibility: ${error instanceof Error ? error.message : "invalid structure"}` };
    }
}
