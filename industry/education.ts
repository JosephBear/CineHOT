import type { GuideDraft } from "@aihot/contracts/education";

// The first guides teach a sequence. The site fills their reading lists from live topic tags.
export const TEACHING_GUIDES: { slug: string; content: GuideDraft }[] = [
  {
    slug: "screenwriting",
    content: {
      title: "编剧 · 写出一场有转折的戏",
      intro: "两个人在车站告别，其中一人想让对方留下。试着让观众从动作读出这个愿望。",
      steps: [
        "给两个人各写一句话，说明他想得到什么、眼前有什么阻力。把两句愿望相互冲突的地方圈出来。",
        "写一页没有对白的剧本。让人物连续试两种做法，第二次必须回应对方刚才的动作。",
        "再写一版，把车票交到另一个人手里。请同伴读完，说出他在哪一个动作之后猜到了结局。用这个反馈调整转折的位置。",
      ],
      direction: "screenwriting", refs: [],
    },
  },
  {
    slug: "directing",
    content: {
      title: "导演 · 用调度表现人物关系",
      intro: "把一场和解戏放在一张餐桌旁。同样的台词，人物什么时候坐下，会怎样改变观众的判断？",
      steps: [
        "画出房间俯视图，标清门、桌子和两个人的起点。找出对话里第一次有人改变主意的那句话。",
        "先排一次固定机位的长镜头。让一个人从门口走到桌边，记下两人距离、视线和遮挡发生变化的时刻。",
        "分别在道歉之前和之后安排坐下的动作，拍两版。静音看回放，请同伴指出哪一版让他更相信和解已经发生。",
      ],
      direction: "directing", refs: [],
    },
  },
  {
    slug: "editing",
    content: {
      title: "剪辑 · 从反应镜头找到节奏",
      intro: "选一段有双人镜头和两个单人近景的对话。只移动一个剪切点，看看观众会更关心谁。",
      steps: [
        "完整听一遍对话，标出停顿、吸气和语气改变的位置。再看静音画面，标出对方第一次有反应的帧。",
        "保留同一条声音，分别在关键台词前、台词中和台词结束后切到听者。记录每一版里最先吸引你注意的动作。",
        "选出信息最清晰的一版，让下一场的声音提前进入。比较观众何时意识到场景将改变，再决定要不要保留这段声音。",
      ],
      direction: "editing", refs: [],
    },
  },
];
