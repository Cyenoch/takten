import { defineBuiltinAuthoring, definePreset } from "@takten/scene";
import { Transform2D } from "@takten/transform";

import { Text2D, TextAlignment, TextDirection, TextOverflow, TextWrap, Typewriter } from "./index";

const size = { min: 0, unit: "px" };
const fraction = { min: 0, max: 1, step: 0.01 };

export const authoring = defineBuiltinAuthoring({
  components: [
    [
      Text2D,
      {
        title: { "zh-CN": "文字" },
        fields: {
          // Documents hold the string itself; the resolver turns it into a handle with `pinText`.
          text: { asset: "string", title: { "zh-CN": "内容" } },
          message: { title: { "zh-CN": "内容是翻译键", en: "Text is a message key" } },
          // The parameters of a message, as JSON.
          params: {
            asset: "string",
            onlyFor: { field: "message", values: [true] },
            advanced: true,
            title: { "zh-CN": "翻译参数", en: "Message parameters" },
          },
          markup: { title: { "zh-CN": "富文本标记", en: "Rich text markup" } },
          font: { asset: "font", inSteps: false, title: { "zh-CN": "字体" } },
          size: { min: 0.1, unit: "px", title: { "zh-CN": "字号", en: "Font size" } },
          bold: { title: { "zh-CN": "粗体" } },
          italic: { title: { "zh-CN": "斜体" } },
          tabularNumbers: {
            advanced: true,
            title: { "zh-CN": "数字等宽", en: "Digits of equal width" },
          },
          lineHeight: {
            min: 0,
            step: 0.05,
            title: { "zh-CN": "行高倍数", en: "Line height factor" },
          },
          letterSpacing: { unit: "px", title: { "zh-CN": "字间距" } },
          paragraphSpacing: { ...size, title: { "zh-CN": "段间距" } },
          maxWidth: { ...size, title: { "zh-CN": "最大宽度" } },
          maxLines: { title: { "zh-CN": "最多行数" } },
          align: {
            enum: {
              start: TextAlignment.Start,
              center: TextAlignment.Center,
              end: TextAlignment.End,
              justify: TextAlignment.Justify,
              left: TextAlignment.Left,
              right: TextAlignment.Right,
            },
            enumTitles: {
              start: { "zh-CN": "行首对齐" },
              end: { "zh-CN": "行尾对齐" },
              justify: { "zh-CN": "两端对齐" },
              left: { "zh-CN": "左对齐" },
              right: { "zh-CN": "右对齐" },
            },
            title: { "zh-CN": "对齐", en: "Alignment" },
          },
          direction: {
            enum: {
              auto: TextDirection.Auto,
              ltr: TextDirection.LeftToRight,
              rtl: TextDirection.RightToLeft,
            },
            enumTitles: {
              ltr: { "zh-CN": "从左到右", en: "Left to right" },
              rtl: { "zh-CN": "从右到左", en: "Right to left" },
            },
            advanced: true,
            title: { "zh-CN": "文字方向", en: "Text direction" },
          },
          wrap: {
            enum: { word: TextWrap.Word, char: TextWrap.Char, none: TextWrap.None },
            enumTitles: {
              word: { "zh-CN": "不拆开单词", en: "Keep words whole" },
              char: { "zh-CN": "任意字符处", en: "At any character" },
              none: { "zh-CN": "不换行" },
            },
            title: { "zh-CN": "换行方式", en: "Line breaks" },
          },
          overflow: {
            enum: {
              visible: TextOverflow.Visible,
              clip: TextOverflow.Clip,
              ellipsis: TextOverflow.Ellipsis,
              "ellipsis-word": TextOverflow.EllipsisWord,
            },
            enumTitles: {
              visible: { "zh-CN": "照常显示" },
              clip: { "zh-CN": "截断" },
              ellipsis: { "zh-CN": "省略号" },
              "ellipsis-word": { "zh-CN": "整词后省略号", en: "Ellipsis after a word" },
            },
            title: { "zh-CN": "超出时" },
          },
          anchorX: { step: 0.1 },
          anchorY: { step: 0.1 },
          visibleCharacters: {
            min: -1,
            step: 1,
            title: { "zh-CN": "显示字符数", en: "Characters shown" },
          },
          visibleRatio: { ...fraction, title: { "zh-CN": "显示比例", en: "Part shown" } },
          color: { color: true },
          alpha: fraction,
          layer: { names: "layer" },
          outlineWidth: { ...size, title: { "zh-CN": "描边粗细" } },
          outlineColor: { color: true, title: { "zh-CN": "描边颜色" } },
          shadowX: {
            unit: "px",
            group: "shadows",
            title: { "zh-CN": "阴影偏移 X", en: "Shadow offset X" },
          },
          shadowY: {
            unit: "px",
            group: "shadows",
            title: { "zh-CN": "阴影偏移 Y", en: "Shadow offset Y" },
          },
          shadowColor: { color: true, group: "shadows", title: { "zh-CN": "阴影颜色" } },
          shadowAlpha: {
            ...fraction,
            group: "shadows",
            title: { "zh-CN": "阴影不透明度", en: "Shadow opacity" },
          },
        },
      },
    ],
    [
      Typewriter,
      {
        title: { "zh-CN": "打字机效果" },
        fields: {
          speed: { min: 0, title: { "zh-CN": "每秒字符数", en: "Characters per second" } },
          duration: { min: 0, unit: "s", title: { "zh-CN": "总时长", en: "Total time" } },
        },
      },
    ],
  ],
  presets: [
    definePreset({
      id: "text/label",
      title: { "zh-CN": "标签" },
      category: "text",
      components: [
        [Transform2D, {}],
        [Text2D, { text: "Text" }],
      ],
    }),
    // Chinese characters fill their square, so lines of them need more space between them than a title has.
    definePreset({
      id: "text/paragraph",
      title: { "zh-CN": "段落" },
      category: "text",
      components: [
        [Transform2D, {}],
        [Text2D, { text: "Text", size: 16, lineHeight: 1.45, maxWidth: 320 }],
      ],
    }),
    definePreset({
      id: "text/rich-text",
      title: { "zh-CN": "富文本" },
      category: "text",
      components: [
        [Transform2D, {}],
        [Text2D, { text: "[b]Rich[/b] [color=#ffaa33]text[/color]", markup: true, maxWidth: 300 }],
      ],
    }),
    definePreset({
      id: "text/typewriter",
      title: { "zh-CN": "打字机文字" },
      category: "text",
      components: [
        [Transform2D, {}],
        [Text2D, { text: "Text", maxWidth: 300, visibleCharacters: 0 }],
        [Typewriter, {}],
      ],
    }),
  ],
});
