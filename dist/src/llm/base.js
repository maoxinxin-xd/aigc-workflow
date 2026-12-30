import { BaseLlmClient, flattenMessagesToPrompt, } from "@miragari/aigc-router";
function isCompleteResponse(v) {
    return (typeof v === "object" &&
        v !== null &&
        !Array.isArray(v) &&
        typeof v.text === "string");
}
export function normalizeWorkflowLlmOutput(name, raw) {
    if (typeof raw === "string") {
        return { text: raw, model: name };
    }
    if (isCompleteResponse(raw)) {
        return { model: name, ...raw };
    }
    if (raw && typeof raw === "object") {
        return { text: JSON.stringify(raw), model: name };
    }
    throw new Error(`Workflow LLM "${name}" 返回了无法识别的结果类型: ${typeof raw}`);
}
/**
 * Workflow LLM 抽象基类（继承自 `@miragari/aigc-router` 的 `BaseLlmClient`）：
 *
 * 特点：
 * 1. 同一个实例可以同时传给 `createRouter({ llm })` 与 `createWorkflowEngine({ llm })`；
 * 2. 接入任意非标准 LLM（内部 RPC、只收单段自然语言的接口）只需继承此类并实现 `invoke()`；
 * 3. 若需要支持多模态看图，按需覆写 `invokeWithImages()` 即可（`supportsVision` 自动生效）；
 * 4. 甚至可以直接用纯程序/规则代码实现 `invoke()`（通过 `input.task` 识别当前节点/阶段，直接返回 JS 对象），
 *    无需调用外部模型即可无缝驱动或混合驱动整条工作流！
 */
export class BaseWorkflowLlmClient extends BaseLlmClient {
    /** 子类覆写 invokeWithImages 后自动变为 true */
    get supportsVision() {
        return typeof this.invokeWithImages === "function";
    }
    /** 统一文本/JSON 入口（模板方法：自动拼接 prompt、透传 task、标准化返回） */
    async complete(req) {
        const invokeInput = {
            ...req,
            prompt: flattenMessagesToPrompt(req.system, req.messages),
        };
        const raw = await this.invoke(invokeInput);
        return normalizeWorkflowLlmOutput(this.name, raw);
    }
    /** 统一多模态看图入口（仅当子类实现了 invokeWithImages 时被引擎调用） */
    async completeWithImages(req) {
        if (typeof this.invokeWithImages !== "function") {
            throw new Error(`Workflow LLM "${this.name}" 未实现 invokeWithImages()，不支持多模态看图`);
        }
        const invokeInput = {
            ...req,
            userPrompt: req.prompt,
            prompt: flattenMessagesToPrompt(req.system, [{ role: "user", content: req.prompt }]),
        };
        const raw = await this.invokeWithImages(invokeInput);
        return normalizeWorkflowLlmOutput(this.name, raw);
    }
}
/**
 * 回调式 Workflow LLM 客户端：适合快速接入非标准接口、或用纯程序逻辑替代 LLM。
 */
export class FunctionWorkflowLlmClient extends BaseWorkflowLlmClient {
    name;
    textFn;
    visionFn;
    constructor(name, handler) {
        super();
        this.name = name;
        if (typeof handler === "function") {
            this.textFn = handler;
        }
        else {
            this.textFn = handler.invoke;
            this.visionFn = handler.invokeWithImages;
        }
    }
    get supportsVision() {
        return typeof this.visionFn === "function";
    }
    async invoke(input) {
        return await this.textFn(input);
    }
    async invokeWithImages(input) {
        if (!this.visionFn) {
            throw new Error(`Workflow LLM "${this.name}" 未配置 invokeWithImages 回调`);
        }
        return await this.visionFn(input);
    }
}
/**
 * 快捷工厂：用 1 个函数（或 `{ invoke, invokeWithImages }`）创建通用 Workflow + Router LLM 客户端。
 */
export function createWorkflowLlmClient(name, handler) {
    return new FunctionWorkflowLlmClient(name, handler);
}
