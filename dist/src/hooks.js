/** 将多个 WorkflowHooks 按顺序组合成一条管道；beforeNode 合并 scopePatch/llm，遇 abort 或 skipWithOutput 立即短路。 */
export function composeWorkflowHooks(...list) {
    const active = list.filter((h) => Boolean(h));
    const beforeHooks = active.filter((h) => typeof h.beforeNode === "function");
    const afterHooks = active.filter((h) => typeof h.afterNode === "function");
    const finishedHooks = active.filter((h) => typeof h.onRunFinished === "function");
    return {
        ...(beforeHooks.length
            ? {
                async beforeNode(ctx) {
                    let mergedPatch;
                    let overrideLlm = undefined;
                    let currentScope = ctx.executionScope ? { ...ctx.executionScope } : undefined;
                    for (const h of beforeHooks) {
                        const decision = await h.beforeNode({
                            ...ctx,
                            ...(currentScope ? { executionScope: { ...currentScope } } : {}),
                        });
                        if (!decision)
                            continue;
                        if (decision.abort || decision.skipWithOutput)
                            return decision;
                        if (decision.executionScopePatch) {
                            mergedPatch = { ...(mergedPatch ?? {}), ...decision.executionScopePatch };
                            currentScope = { ...(currentScope ?? {}), ...decision.executionScopePatch };
                        }
                        if (decision.llm) {
                            overrideLlm = decision.llm;
                        }
                    }
                    if (!mergedPatch && !overrideLlm)
                        return undefined;
                    return {
                        ...(mergedPatch ? { executionScopePatch: mergedPatch } : {}),
                        ...(overrideLlm ? { llm: overrideLlm } : {}),
                    };
                },
            }
            : {}),
        ...(afterHooks.length
            ? {
                async afterNode(ctx) {
                    for (const h of afterHooks) {
                        await h.afterNode(ctx);
                    }
                },
            }
            : {}),
        ...(finishedHooks.length
            ? {
                async onRunFinished(ctx) {
                    for (const h of finishedHooks) {
                        await h.onRunFinished(ctx);
                    }
                },
            }
            : {}),
    };
}
export function normalizeWorkflowHooks(hooks) {
    if (!hooks)
        return {};
    return Array.isArray(hooks) ? composeWorkflowHooks(...hooks) : hooks;
}
export async function safeAfterNode(hooks, ctx) {
    if (!hooks.afterNode)
        return;
    try {
        await hooks.afterNode(ctx);
    }
    catch {
        // 观测/账单钩子异常不影响工作流主状态机
    }
}
export async function safeRunFinished(hooks, ctx) {
    if (!hooks.onRunFinished)
        return;
    try {
        await hooks.onRunFinished(ctx);
    }
    catch {
        // Webhook/结算钩子异常不影响快照返回
    }
}
