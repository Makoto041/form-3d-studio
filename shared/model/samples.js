// サンプル作品。色や寸法だけを変えた派生ではなく、断面・輪郭・模様・加工・部品構成がそれぞれ異なる。
// 保存するのはこの設計データだけで、メッシュ・STL・検証結果は毎回ここから再生成する。
import { MODEL_VERSION, DEFAULT_FORM, DEFAULT_SURFACE, defaultPart } from './schema.js';

const body = (form, profile, surface = {}, features = {}) => ({
  id: 'body', role: 'body', form: { ...DEFAULT_FORM, ...form }, profile,
  surface: { ...DEFAULT_SURFACE, ...surface }, features,
});
const work = (name, color, parts, material = 'PLA') => ({ version: MODEL_VERSION, name, material, color, parts });

export const SAMPLES = [
  {
    id: 'spiral',
    title: 'Spiral',
    summary: '6 号鉢（直径約 18cm）が入る鉢カバー。ゆるく膨らむ輪郭に、ひねったリブ。',
    model: work('Spiral', '#b9b4a8', [body(
      { width: 212, depth: 212, height: 186, wall: 2.4, base: 3.2, chamfer: 1.5 },
      [{ at: 0, scale: 0.8 }, { at: 0.38, scale: 0.97 }, { at: 0.78, scale: 1 }, { at: 1, scale: 0.97 }],
      { kind: 'ribs', count: 28, depth: 3, twist: 48, fade: 'ends' },
    )]),
  },
  {
    id: 'organic',
    title: 'Organic',
    summary: '左右非対称の花瓶。ゆらぐ断面が高さとともに移ろい、胴から首へ絞って口で開く。',
    model: work('Organic', '#d4c7ab', [body(
      { width: 124, depth: 106, height: 214, wall: 2.4, base: 3, organic: 0.17, seed: 7, twist: 28, leanX: 13, leanY: -6, chamfer: 1 },
      [{ at: 0, scale: 0.64 }, { at: 0.3, scale: 1 }, { at: 0.72, scale: 0.58 }, { at: 1, scale: 0.74 }],
    )]),
  },
  {
    id: 'ridge',
    title: 'Ridge',
    summary: '間隔をあけた平たい縦リブの植木鉢。内側はなめらかで、底に排水穴。',
    model: work('Ridge', '#8e8f8b', [body(
      { width: 172, depth: 172, height: 158, wall: 2.4, base: 3.2, chamfer: 1, inner: 'smooth' },
      [{ at: 0, scale: 0.86 }, { at: 1, scale: 1 }],
      { kind: 'fins', count: 18, depth: 4, twist: 0, fade: 'none' },
      { drain: { count: 5, diameter: 9, spread: 0.5 } },
    )], 'PETG'),
  },
  {
    id: 'pebble',
    title: 'Pebble',
    summary: '小石のような輪郭の小物トレー。面取りした底と、わずかに開く縁。',
    model: work('Pebble', '#c2a983', [body(
      { width: 192, depth: 132, height: 24, wall: 2.6, base: 2.6, squareness: 0.2, squarenessTop: 0.2, organic: 0.15, seed: 12, chamfer: 1.5 },
      [{ at: 0, scale: 0.93 }, { at: 1, scale: 1 }],
    )]),
  },
  {
    id: 'modular',
    title: 'Modular',
    summary: '3 × 2 の仕切りと、左右に持ち手の切り欠きを備えたデスク収納。',
    model: work('Modular', '#3a3b39', [body(
      { width: 224, depth: 112, height: 58, wall: 2.4, base: 2.4, squareness: 0.85, squarenessTop: 0.85, chamfer: 1 },
      [{ at: 0, scale: 0.97 }, { at: 1, scale: 1 }],
      {},
      { dividers: { columns: 3, rows: 2, thickness: 1.6, height: 0.75 }, grips: { width: 30, depth: 10 } },
    )]),
  },
  {
    id: 'duo',
    title: 'Duo',
    summary: 'フルートの鉢と、その足元の輪郭から作った受け皿の 2 部品。すき間 2mm で別々に造形する。',
    model: work('Duo', '#b9694a', [
      body(
        { width: 152, depth: 152, height: 138, wall: 2.4, base: 3, chamfer: 1 },
        [{ at: 0, scale: 0.72 }, { at: 0.6, scale: 0.98 }, { at: 1, scale: 1 }],
        { kind: 'flutes', count: 20, depth: 2.4, twist: 0, fade: 'ends' },
        { drain: { count: 5, diameter: 8, spread: 0.5 } },
      ),
      { ...defaultPart('saucer'), fit: { to: 'body', clearance: 2 } },
    ], 'PETG'),
  },
];

export const getSample = (id) => SAMPLES.find((sample) => sample.id === id) ?? null;

// 新しく作るときの出発点。AI は「どの原型から始めて、何を変えるか」を返す。
export const ARCHETYPES = [
  {
    id: 'planter', label: '鉢カバー', description: '穴のない鉢カバー。ゆるく膨らむ輪郭。',
    model: work('鉢カバー', '#b9b4a8', [body({ width: 200, depth: 200, height: 180, base: 3.2 }, [{ at: 0, scale: 0.84 }, { at: 0.45, scale: 0.98 }, { at: 1, scale: 1 }])]),
  },
  {
    id: 'pot', label: '植木鉢', description: '排水穴のある植木鉢。',
    model: work('植木鉢', '#b9b4a8', [body({ width: 160, depth: 160, height: 140 }, [{ at: 0, scale: 0.74 }, { at: 1, scale: 1 }], {}, { drain: { ...{ count: 5, diameter: 8, spread: 0.5 } } })]),
  },
  {
    id: 'vase', label: '花瓶', description: '胴が膨らみ、首で絞って口で開く花瓶。',
    model: work('花瓶', '#b9b4a8', [body({ width: 120, depth: 120, height: 200, base: 3 }, [{ at: 0, scale: 0.66 }, { at: 0.32, scale: 1 }, { at: 0.74, scale: 0.56 }, { at: 1, scale: 0.7 }])]),
  },
  {
    id: 'tray', label: 'トレー', description: '浅い小物トレー。',
    model: work('トレー', '#b9b4a8', [body({ width: 180, depth: 120, height: 24, wall: 2.4, base: 2.4, squareness: 0.6, squarenessTop: 0.6 }, [{ at: 0, scale: 0.95 }, { at: 1, scale: 1 }])]),
  },
  {
    id: 'organizer', label: 'デスク収納', description: '仕切りのある箱形の収納。',
    model: work('デスク収納', '#b9b4a8', [body({ width: 200, depth: 100, height: 60, wall: 2.4, base: 2.4, squareness: 0.85, squarenessTop: 0.85 }, [{ at: 0, scale: 0.97 }, { at: 1, scale: 1 }], {}, { dividers: { columns: 3, rows: 1, thickness: 1.6, height: 0.8 } })]),
  },
  {
    id: 'pot-set', label: '鉢と受け皿', description: '排水穴のある鉢と、合わせた受け皿の 2 部品。',
    model: work('鉢と受け皿', '#b9b4a8', [
      body({ width: 150, depth: 150, height: 136 }, [{ at: 0, scale: 0.74 }, { at: 1, scale: 1 }], {}, { drain: { count: 5, diameter: 8, spread: 0.5 } }),
      defaultPart('saucer'),
    ]),
  },
  {
    // 蓋なしの箱。壁を垂直（輪郭の太さが一定）・角ばり最大にして、内寸 = 外寸 − 肉厚 × 2、内側の深さ = 高さ − 底厚 が成り立つ形にする。
    // 蓋・ねじ・嵌合する蓋は作らない（語彙に無い）。
    id: 'case', label: 'ケース', description: '蓋なしの箱形ケース。壁は垂直で、内寸を指定できる。',
    model: work('ケース', '#b9b4a8', [body({ width: 104, depth: 74, height: 52, wall: 2, base: 2, squareness: 1, squarenessTop: 1, chamfer: 0.5 }, [{ at: 0, scale: 1 }, { at: 1, scale: 1 }])]),
  },
];
export const getArchetype = (id) => ARCHETYPES.find((archetype) => archetype.id === id) ?? null;
