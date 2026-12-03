import { deflateSync } from "node:zlib";
import type { WorkflowSpec } from "../src/index.js";

/** 纯 Node 生成合法 128x128 RGBA PNG Data URL（零外部图片依赖，满足 Seedream 5.5 输入规范） */
function makeProceduralPngDataUrl(
  size: number,
  pixelFn: (x: number, y: number, w: number, h: number) => [number, number, number, number],
): string {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    const rowStart = y * (size * 4 + 1);
    raw[rowStart] = 0; // filter None
    for (let x = 0; x < size; x++) {
      const [r, g, b, a] = pixelFn(x, y, size, size);
      const off = rowStart + 1 + x * 4;
      raw[off] = r;
      raw[off + 1] = g;
      raw[off + 2] = b;
      raw[off + 3] = a;
    }
  }

  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, "ascii");
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crcBuf]);
  };

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${png.toString("base64")}`;
}

export const PRESET_ASSETS = {
  aurora_cube: makeProceduralPngDataUrl(128, (x, y, w, h) => {
    const nx = (x - w / 2) / (w / 2);
    const ny = (y - h / 2) / (h / 2);
    const inBox = Math.abs(nx) < 0.56 && Math.abs(ny) < 0.56;
    if (!inBox) return [244, 246, 250, 255];
    const r = Math.round(70 + (nx + 0.6) * 95);
    const g = Math.round(130 + (ny + 0.6) * 90);
    const b = Math.round(235 - nx * 40);
    return [Math.min(255, Math.max(0, r)), Math.min(255, Math.max(0, g)), Math.min(255, Math.max(0, b)), 255];
  }),
  amber_bottle: makeProceduralPngDataUrl(128, (x, y, w, h) => {
    const nx = (x - w / 2) / (w / 2);
    const ny = (y - h / 2) / (h / 2);
    const isCap = Math.abs(nx) < 0.18 && ny > -0.68 && ny < -0.34;
    const isBody = Math.abs(nx) < 0.36 && ny >= -0.34 && ny < 0.66;
    if (isCap) return [38, 35, 32, 255];
    if (isBody) {
      const shade = 1 - Math.abs(nx) * 0.65;
      return [Math.round(225 * shade), Math.round(145 * shade), Math.round(62 * shade), 255];
    }
    return [248, 245, 240, 255];
  }),
  jade_orb: makeProceduralPngDataUrl(128, (x, y, w, h) => {
    const nx = (x - w / 2) / (w / 2);
    const ny = (y - h / 2) / (h / 2);
    const dist = Math.hypot(nx, ny);
    if (dist > 0.58) return [242, 247, 245, 255];
    const spec = Math.max(0, 1 - Math.hypot(nx + 0.22, ny + 0.22) * 1.9);
    const r = Math.round(40 + spec * 190);
    const g = Math.round(175 + spec * 75);
    const b = Math.round(145 + spec * 90);
    return [Math.min(255, r), Math.min(255, g), Math.min(255, b), 255];
  }),
};

/** 闭环 B 预置固化工作流：展示 AI-First 契约（options / presets / allowUpload / constants / 并行 DAG） */
export function buildBuiltinWorkflows(): WorkflowSpec[] {
  return [
    {
      format: "aigc-workflow",
      version: 1,
      meta: {
        id: "studio.product-dual-poster",
        name: "单品双景海报 + 融合主视觉",
        version: "1.0.0",
        summary: "选定单品预设或上传商品图，由 LLM 策划双分镜词，并行生 2 张概念图再融合为电影感主视觉海报",
        whenToUse: [
          "已有单品主体图，需要快速出多视角电商/品牌主视觉海报",
          "想体验 AI 自动填槽、预设素材选择与并行 DAG 缓存",
        ],
        whenNotToUse: ["纯文字创作无商品图", "视频剪辑或音频合成"],
        tags: ["电商", "海报", "并行生成", "AI-First"],
        examples: [
          {
            intent: "用琥珀香氛瓶做一套极简棚拍风海报，氛围是清晨阳光与亚麻布料",
            slots: { product: "preset:amber_bottle", style: "minimal", scene_mood: "清晨阳光与亚麻布料" },
          },
        ],
      },
      slots: [
        {
          name: "product",
          label: "单品素材",
          kind: "image",
          required: true,
          description: "商品主体图：可直接选品牌预设，也可上传自定义图片",
          allowUpload: true,
          presets: [
            {
              id: "amber_bottle",
              label: "琥珀香氛瓶",
              description: "暖琥珀色极简玻璃香水瓶概念色块",
              asset: { kind: "image", url: PRESET_ASSETS.amber_bottle, label: "琥珀香氛瓶", width: 128, height: 128 },
            },
            {
              id: "aurora_cube",
              label: "极光玻璃魔方",
              description: "蓝紫渐变半透明科技立方体",
              asset: { kind: "image", url: PRESET_ASSETS.aurora_cube, label: "极光玻璃魔方", width: 128, height: 128 },
            },
            {
              id: "jade_orb",
              label: "青瓷玉石球",
              description: "温润翡翠青绿色几何球体雕塑",
              asset: { kind: "image", url: PRESET_ASSETS.jade_orb, label: "青瓷玉石球", width: 128, height: 128 },
            },
          ],
        },
        {
          name: "style",
          label: "视觉风格",
          kind: "choice",
          required: false,
          default: "minimal",
          allowCustom: true,
          description: "整体光影与美术基调",
          options: [
            { value: "minimal", label: "极简棚拍", description: "柔和漫反射自然光、干净高级留白" },
            { value: "cyber", label: "赛博霓虹", description: "雨夜深色金属质感、冷暖霓虹反光" },
            { value: "botanical", label: "自然森系", description: "晨露绿植、温润木质与自然斑驳光影" },
          ],
        },
        {
          name: "scene_mood",
          label: "场景故事 / 氛围",
          kind: "text",
          required: true,
          description: "希望海报呈现的具体环境、光影情绪或故事关键词（例如：海边日落礁石、东京雨夜橱窗）",
        },
      ],
      constants: [
        {
          name: "art_direction",
          kind: "text",
          value: "商业广告摄影级别质感，构图克制高级，不要出现任何杂乱水印或廉价促销文字",
          description: "工作流内置固定工艺标准，外部调用方不可覆盖",
        },
      ],
      nodes: [
        { id: "start", type: "start", title: "开始" },
        {
          id: "director",
          type: "llm",
          title: "分镜提示词策划",
          mode: "json",
          prompt:
            "参考单品 {{start.slots.product}}，风格「{{start.slots.style}}」，场景氛围「{{start.slots.scene_mood}}」，遵循内部标准「{{start.constants.art_direction}}」。请生成两句精炼的中文画面提示词（分别用于英雄主景与材质微距特写）以及一句融合海报提示词。",
          outputFields: [
            { name: "hero_prompt", description: "英雄主景构图提示词（50-90字中文）" },
            { name: "detail_prompt", description: "材质光影微距特写提示词（50-90字中文）" },
            { name: "merge_prompt", description: "融合两张图视觉语言的主海报提示词（60-100字中文）" },
          ],
        },
        {
          id: "gen_hero",
          type: "generate",
          title: "并行生图 · 英雄主景",
          outputKind: "image",
          prompt: "{{director.fields.hero_prompt}}，主体造型配色参考 {{start.slots.product}}",
          requirements: "1K 分辨率，1:1 方图，不要水印",
          target: "image.seedream-5-5#generate",
          allowPromptRewrite: false,
        },
        {
          id: "gen_detail",
          type: "generate",
          title: "并行生图 · 材质特写",
          outputKind: "image",
          prompt: "{{director.fields.detail_prompt}}，材质色系参考 {{start.slots.product}}",
          requirements: "1K 分辨率，1:1 方图，不要水印",
          target: "image.seedream-5-5#generate",
          allowPromptRewrite: false,
        },
        {
          id: "gen_merge",
          type: "generate",
          title: "汇聚融合 · 最终主视觉",
          outputKind: "image",
          prompt:
            "{{director.fields.merge_prompt}}。融合 {{gen_hero.outputs.0}} 的空间光影与 {{gen_detail.outputs.0}} 的材质细节，生成最终电影级品牌海报。",
          requirements: "1.5K 分辨率，16:9 横屏电影海报，不要水印",
          target: "image.seedream-5-5#generate",
          allowPromptRewrite: false,
        },
        { id: "end", type: "end", title: "输出" },
      ],
      edges: [
        { from: "start", to: "director" },
        { from: "director", to: "gen_hero" },
        { from: "director", to: "gen_detail" },
        { from: "gen_hero", to: "gen_merge" },
        { from: "gen_detail", to: "gen_merge" },
        { from: "gen_merge", to: "end" },
      ],
      outputs: [
        { name: "final_poster", kind: "image", source: "{{gen_merge.outputs.0}}", description: "16:9 最终融合品牌海报" },
        { name: "hero_shot", kind: "image", source: "{{gen_hero.outputs.0}}", description: "英雄主景图" },
        { name: "detail_shot", kind: "image", source: "{{gen_detail.outputs.0}}", description: "材质特写图" },
        { name: "director_prompt", kind: "text", source: "{{director.fields.merge_prompt}}", description: "策划生成的主海报文案" },
      ],
    },
    {
      format: "aigc-workflow",
      version: 1,
      meta: {
        id: "brand.locked-preset-rgba-poster",
        name: "锁定预设透明主体 + 海报合成",
        version: "1.0.0",
        summary: "严格锁定从品牌预设资产中选择主体（禁止任意上传），先生成原生透明底 RGBA 元素，再合成沉浸式场景海报",
        whenToUse: ["品牌 IP / 资产库严格管控，禁止随意替换外部参考图", "需要同时交付透明贴纸与场景海报"],
        whenNotToUse: ["需要用户自定义上传照片"],
        tags: ["透明RGBA", "锁定预设", "品牌IP"],
      },
      slots: [
        {
          name: "brand_object",
          label: "品牌资产（锁定预设）",
          kind: "image",
          required: true,
          allowUpload: false,
          description: "仅允许从预设库中选择，确保品牌视觉资产一致性",
          presets: [
            {
              id: "aurora_cube",
              label: "极光玻璃魔方",
              description: "蓝紫渐变半透明科技立方体",
              asset: { kind: "image", url: PRESET_ASSETS.aurora_cube, label: "极光玻璃魔方", width: 128, height: 128 },
            },
            {
              id: "jade_orb",
              label: "青瓷玉石球",
              description: "温润翡翠青绿色几何球体雕塑",
              asset: { kind: "image", url: PRESET_ASSETS.jade_orb, label: "青瓷玉石球", width: 128, height: 128 },
            },
          ],
        },
        {
          name: "backdrop",
          label: "海报背景主题",
          kind: "text",
          required: true,
          description: "要把透明主体置入的舞台场景，如：未来美术馆展厅、月光水面",
        },
      ],
      nodes: [
        { id: "start", type: "start", title: "开始" },
        {
          id: "gen_rgba",
          type: "generate",
          title: "生成透明底 RGBA 主体",
          outputKind: "image",
          prompt: "以 {{start.slots.brand_object}} 为灵感，打造一件精致的 3D 玻璃雕塑艺术品主体，独立居中，带透明背景",
          requirements: "透明背景 PNG，1K 分辨率，1:1 方图，不要水印",
          target: "image.seedream-5-5#rgba",
          allowPromptRewrite: false,
        },
        {
          id: "gen_scene",
          type: "generate",
          title: "透明主体融入场景海报",
          outputKind: "image",
          prompt: "将 {{gen_rgba.outputs.0}} 自然摆放在「{{start.slots.backdrop}}」中央，呈现柔和真实的环境反射与电影级景深光影",
          requirements: "1.5K 分辨率，16:9 横屏，不要水印",
          target: "image.seedream-5-5#generate",
          allowPromptRewrite: false,
        },
        { id: "end", type: "end", title: "输出" },
      ],
      edges: [
        { from: "start", to: "gen_rgba" },
        { from: "gen_rgba", to: "gen_scene" },
        { from: "gen_scene", to: "end" },
      ],
      outputs: [
        { name: "transparent_asset", kind: "image", source: "{{gen_rgba.outputs.0}}", description: "原生透明通道 RGBA 雕塑素材" },
        { name: "scene_poster", kind: "image", source: "{{gen_scene.outputs.0}}", description: "场景融合海报" },
      ],
    },
  ];
}

export const DYNAMIC_EXAMPLES = [
  {
    id: "dual_branch_merge",
    label: "闭环 A · 并发分镜融合",
    intent:
      "帮我设计一条工作流：根据用户输入的产品主题，先用 LLM 拆出「前景主体」和「背景氛围」两句提示词，再并行生成 2 张 1K 概念图，最后把两张图融合成一张 16:9 电影感横屏海报（都不要水印）。",
    sampleSlots: { topic: "一块漂浮在冰川极光下的钛金属机械手表" },
  },
  {
    id: "rgba_then_poster",
    label: "透明贴纸 → 场景海报",
    intent:
      "根据用户的角色描述，先生成一张带透明背景（RGBA）的 3D 潮玩手办立绘，再把这张透明手办放到赛博东京雨夜橱窗海报里，最后同时输出透明手办和完整海报。",
    sampleSlots: { character: "戴橘色护目镜的机械小狐狸潮玩" },
  },
  {
    id: "edit_hint",
    label: "对话改流示例",
    intent: "把最后一张海报改成 9:16 竖屏小红书封面比例，并要求画面带有暖金色落日逆光。",
    isEditDemo: true,
  },
];
