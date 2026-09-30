import type { Lang } from "../shared/plan.ts";

export const SPEECH_LANG: Record<Lang, string> = { en: "en-MY", ms: "ms-MY", zh: "zh-CN" };

export const EXAMPLES: Record<Lang, string[]> = {
  en: [
    "Stack the red boxes on pallet A, three high.",
    "Tend the CNC: machine all the billets.",
    "Sort the boxes by colour.",
    "Reject the damaged boxes.",
    "Can you lift the crate?",
    "Boss, move everything to pallet B, slowly can?",
    "How many boxes are on the conveyor?",
    "Undo that.",
  ],
  ms: [
    "Susun kotak merah atas palet A, tiga tingkat.",
    "Proses semua bilet dalam mesin CNC.",
    "Asingkan kotak ikut warna.",
    "Buang kotak rosak.",
    "Boleh angkat peti itu?",
    "Pindahkan semua kotak ke palet B, perlahan.",
    "Berapa kotak di konveyor?",
    "Batal.",
  ],
  zh: [
    "把红色箱子叠到A号托盘上，三层。",
    "给机床上下料，把所有坯料加工完。",
    "按颜色分拣箱子。",
    "把损坏的箱子扔掉。",
    "你能搬动板条箱吗？",
    "把所有箱子慢慢搬到B号托盘。",
    "传送带上有几个箱子？",
    "撤销。",
  ],
};

export const UI: Record<Lang, Record<string, string>> = {
  en: {
    placeholder: "Tell the robot what to do…",
    thinking: "Planning…",
    greeting:
      "This is a live cell: a conveyor of boxes (one fragile, one flagged as damaged by the camera), two pallets with a 14 kg crate on B, a reject bin, and a CNC machine with a table of raw billets. Tell the arm what to do in English, BM or 中文, ask it about the cell, or tap an example.",
    ready: "Simulation finished. Review it, then approve to export the program.",
    exported: "Program exported. Load it on the teach pendant and dry-run it at reduced speed first.",
    blocked: "I didn't run this plan.",
    reset: "Cell reset. Boxes are back on the conveyor and the billets are raw again.",
    listening: "Listening…",
    micError: "I couldn't hear that. Check the microphone permission and try again.",
    fragileSlow: "The simulation slowed the arm to 250 mm/s while it carried the fragile box.",
  },
  ms: {
    placeholder: "Beritahu robot apa yang perlu dibuat…",
    thinking: "Sedang merancang…",
    greeting:
      "Ini sel secara langsung: konveyor kotak (satu mudah pecah, satu ditanda rosak oleh kamera), dua palet dengan peti 14 kg di B, tong reject, dan mesin CNC dengan meja bilet mentah. Beri arahan dalam BM, English atau 中文, tanya tentang sel, atau pilih contoh.",
    ready: "Simulasi selesai. Semak, kemudian luluskan untuk eksport program.",
    exported: "Program dieksport. Muatkan ke teach pendant dan uji pada kelajuan rendah dahulu.",
    blocked: "Pelan ini tidak dijalankan.",
    reset: "Sel ditetapkan semula. Kotak kembali ke konveyor dan bilet kembali mentah.",
    listening: "Sedang mendengar…",
    micError: "Tidak dapat mendengar. Semak kebenaran mikrofon dan cuba lagi.",
    fragileSlow: "Simulasi memperlahankan lengan ke 250 mm/s semasa membawa kotak mudah pecah.",
  },
  zh: {
    placeholder: "告诉机器人要做什么…",
    thinking: "正在规划…",
    greeting:
      "这是一个实时工作单元：一条传送带上有箱子（一个易碎，一个被摄像头标记为损坏），两个托盘（B号上有一个14公斤的板条箱），一个废料箱，还有一台数控机床和一张放着毛坯的零件台。用中文、英文或马来文下指令、提问，或点一个示例。",
    ready: "仿真完成。确认无误后批准并导出程序。",
    exported: "程序已导出。请先在示教器上以低速试运行。",
    blocked: "这个计划没有执行。",
    reset: "工作单元已重置，箱子回到传送带上，坯料恢复为毛坯。",
    listening: "正在聆听…",
    micError: "没有听清。请检查麦克风权限后再试。",
    fragileSlow: "搬运易碎箱时，仿真把速度降到了250 mm/s。",
  },
};
