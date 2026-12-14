// 网页端的 Closure 作用域导出补丁。
//
// 背景：Antigravity 2.39 起把 main.js 包成 Closure IIFE，原生组件符号（vS/wS/xS 这些）
// 缩进闭包里，globalThis 上取不到。桌面端靠 CDP 暂停到调用帧、在闭包内部 eval 来导出，
// 网页端（手机浏览器）没有 CDP，只能改写 main.js 本身。
//
// 做法：在 main.js 最外层 IIFE 结束前（`}).call(this);` 之前）插入一段导出代码。
// 因为这段代码位于闭包内部，能直接读到所有顶层变量；逐名 try/catch，取不到的跳过。
// 导出结果挂到 globalThis.__agyScopeExports，供 native-host 的
// __agyResolveNativeBindings 走正常路径解析。
//
// 关键约束：
//   1. 插入点必须是最后一个 `}).call(this);`——main.js 内部还有嵌套的同名结尾。
//   2. 逐名 try/catch：19709 个名字里有少量在嵌套作用域，取不到是正常的（实测约 1500 个）。
//   3. 只导出 function/object，跳过 primitives——符号解析只需要组件。
//   4. 补丁只改 main.js 源码，不改变其执行语义；语法必须保持合法（调用方负责校验）。

import { declaredNativeNames } from './native-cache.mjs';

const OUTER_IIFE_END = '}).call(this);';
const EXPORTS_KEY = '__agyScopeExports';

// 单个补丁块最多插入多少个符号名。19709 个名字拼成一条语句会让 V8 的函数体积
// 超过内部限制（实测解析变慢且部分引擎报错），因此按批切成多个 IIFE。
const NAMES_PER_CHUNK = 2500;

/**
 * 生成注入到 main.js 闭包内部的导出代码。
 * @param {string[]} names 需要导出的变量名
 * @returns {string} 可直接插在 `}).call(this);` 之前的 JS 片段
 */
export function buildScopeExportCode(names) {
  if (!Array.isArray(names) || names.length === 0) return '';
  const parts = [];
  for (let i = 0; i < names.length; i += NAMES_PER_CHUNK) {
    const slice = names.slice(i, i + NAMES_PER_CHUNK);
    // 第一批负责创建导出袋，后续批次复用。
    const init = i === 0
      ? `globalThis.${EXPORTS_KEY}=globalThis.${EXPORTS_KEY}||Object.create(null);`
      : `globalThis.${EXPORTS_KEY}=globalThis.${EXPORTS_KEY}||Object.create(null);`;
    let body = `;(function(){${init}var __agy_o=globalThis.${EXPORTS_KEY};`;
    body += 'var __agy_s=function(k,v){try{if(v!==null&&v!==void 0&&v!==globalThis&&(typeof v==="function"||(typeof v==="object"&&!Array.isArray(v)))){__agy_o[k]=v;}}catch(e){}};';
    for (const name of slice) {
      // 用 typeof 守卫避免 ReferenceError；比只靠 try/catch 更容易被引擎优化。
      body += `try{if(typeof ${name}!=="undefined")__agy_s(${JSON.stringify(name)},${name});}catch(e){}`;
    }
    body += '})();';
    parts.push(body);
  }
  return parts.join('');
}

/**
 * 把导出代码插进 main.js 源码。
 * 找不到插入点时原样返回（宁可功能缺失，也不能让页面白屏）。
 * @param {string} source main.js 源码
 * @param {{names?: string[]}} [options]
 * @returns {{ source: string, patched: boolean, names: string[], reason?: string }}
 */
export function injectScopeExport(source, { names } = {}) {
  if (typeof source !== 'string' || !source) {
    return { source: source ?? '', patched: false, names: [], reason: '源码为空' };
  }
  const index = source.lastIndexOf(OUTER_IIFE_END);
  if (index < 0) {
    return { source, patched: false, names: [], reason: '未找到最外层 IIFE 结束点' };
  }
  const list = Array.isArray(names) && names.length ? names : declaredNativeNames(source);
  if (!list.length) {
    return { source, patched: false, names: [], reason: '未识别到可导出的变量' };
  }
  const code = buildScopeExportCode(list);
  if (!code) {
    return { source, patched: false, names: [], reason: '导出代码为空' };
  }
  const patched = source.slice(0, index) + code + source.slice(index);
  return { source: patched, patched: true, names: list };
}

/** 导出袋的全局键名，供测试与诊断使用。 */
export const SCOPE_EXPORTS_KEY = EXPORTS_KEY;
