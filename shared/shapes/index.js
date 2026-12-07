// 形状レジストリ。新しい形状はモジュールを 1 つ足してここに登録するだけで、
// 入力検証・UI のスライダー・AI 向けスキーマ・モック解釈に反映される。
import * as planter from './planter.js';
import * as tray from './tray.js';
import * as saucer from './saucer.js';

export const SHAPES = Object.freeze({ planter, tray, saucer });
export const SHAPE_TYPES = Object.freeze(Object.keys(SHAPES));

export function getShape(type) {
  return Object.hasOwn(SHAPES, type) ? SHAPES[type] : null;
}
