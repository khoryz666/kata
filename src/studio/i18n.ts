import type { Lang } from "../shared/plan.ts";

export const SPEECH_LANG: Record<Lang, string> = { en: "en-MY", ms: "ms-MY", zh: "zh-CN" };

export const EXAMPLES: Record<Lang, string[]> = {
  en: [
    "Stack the red boxes on pallet A, three high.",
    "Put the blue boxes on pallet B.",
    "Yellow box goes in the reject bin.",
    "Boss, move everything to pallet B, slowly can?",
  ],
  ms: [
    "Susun kotak merah atas palet A, tiga tingkat.",
    "Letak kotak biru atas palet B.",
    "Kotak kuning masuk tong reject.",
    "Pindahkan semua kotak ke palet B, perlahan.",
  ],
  zh: ["把红色箱子叠到A号托盘上，三层。", "把蓝色箱子放到B号托盘。", "黄色箱子放进废料箱。", "把所有箱子慢慢搬到B号托盘。"],
};

export const UI: Record<Lang, Record<string, string>> = {
  en: {
    placeholder: "Tell the robot what to do…",
    thinking: "Planning…",
    greeting:
      "This is a live palletising cell: a conveyor of boxes, two pallets and a reject bin. Tell the arm what to do in English, BM or 中文, or tap an example.",
    ready: "Simulation finished. Review it, then approve to export the program.",
    exported: "Program exported. Load it on the teach pendant and dry-run it at reduced speed first.",
    blocked: "I didn't run this plan.",
    reset: "Cell reset. All boxes are back on the conveyor.",
    listening: "Listening…",
    micError: "I couldn't hear that. Check the microphone permission and try again.",
  },
  ms: {
    placeholder: "Beritahu robot apa yang perlu dibuat…",
    thinking: "Sedang merancang…",
    greeting:
      "Ini sel paletan secara langsung: konveyor kotak, dua palet dan tong reject. Beri arahan dalam BM, English atau 中文, atau pilih contoh.",
    ready: "Simulasi selesai. Semak, kemudian luluskan untuk eksport program.",
    exported: "Program dieksport. Muatkan ke teach pendant dan uji pada kelajuan rendah dahulu.",
    blocked: "Pelan ini tidak dijalankan.",
    reset: "Sel ditetapkan semula. Semua kotak kembali ke konveyor.",
    listening: "Sedang mendengar…",
    micError: "Tidak dapat mendengar. Semak kebenaran mikrofon dan cuba lagi.",
  },
  zh: {
    placeholder: "告诉机器人要做什么…",
    thinking: "正在规划…",
    greeting: "这是一个实时码垛工作单元：一条放着箱子的传送带、两个托盘和一个废料箱。用中文、英文或马来文下指令，或点一个示例。",
    ready: "仿真完成。确认无误后批准并导出程序。",
    exported: "程序已导出。请先在示教器上以低速试运行。",
    blocked: "这个计划没有执行。",
    reset: "工作单元已重置，所有箱子回到传送带上。",
    listening: "正在聆听…",
    micError: "没有听清。请检查麦克风权限后再试。",
  },
};
