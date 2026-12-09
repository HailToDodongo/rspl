/**
* @copyright 2023 - Max Bebök
* @license Apache-2.0
*/

import { ast2asm } from "./ast2asm";
import { writeASM } from "./writer/asmWriter";
import {astNormalizeFunctions, astNormalizeState, astNormalizeUniforms, astNormalizeAttributes} from "./astNormalize";
import nearly from "nearley";
import grammarDef from "./grammar.cjs";
import state from "./state.js";
import {normalizeASM} from "./asmNormalize.js";
import {asmOptimize, asmOptimizePattern, printReorderStats, resetReorderStats} from "./optimizer/asmOptimizer.js";
import {asmInitDeps, asmScanDeps} from "./optimizer/asmScanDeps.js";
import {evalFunctionCost} from "./optimizer/eval/evalCost.js";
import {preprocess, stripComments} from "./preproc/preprocess.js";
import {validateMemory} from "./memory/memoryValidator.js";
import rspq from "./targets/rspq.js";
import magma from "./targets/magma.js";
import armips from "./targets/armips.js";

const grammar = nearly.Grammar.fromCompiled(grammarDef);

/**
 * @param {string} source
 * @param {string} funcName
 * @return {[number, number]}
 */
export function getFunctionStartEnd(source, funcName)
{
  const funcIdx = source.search(new RegExp(`^${funcName}:( (##|//) .*)?$`, "m"));
  if(funcIdx === -1) {
    throw new Error("Function " + funcName + " not found in output file!");
  }
  for(let i = funcIdx; i + 1 < source.length; ++i) {
    if(source[i] === "\n" && /[A-Za-z0-9]/.test(source[i + 1]))return [funcIdx, i];
  }
  return [funcIdx, source.length];
}

/**
 * @param {string} source
 * @param {PatchRegion} region
 * @return {[number, number]|undefined}
 */
function getRegionStartEnd(source, [markerStart, markerEnd])
{
  const start = source.indexOf(markerStart);
  if(start === -1)return undefined;
  let end = start + markerStart.length;
  for(;;) {
    end = source.indexOf(markerEnd, end);
    if(end === -1)throw new Error("Section " + markerStart.trim() + " has no end in output file!");
    end += markerEnd.length;
    if(end === source.length || source[end] === "\n")return [start, end];
  }
}

/**
 * Replaces the named functions and the given sections (e.g. state) of an existing output file
 * @param {string} oldAsm
 * @param {string} newAsm
 * @param {string[]} funcNames
 * @param {PatchRegion[]} regions
 * @return {string}
 */
export function patchAsmFunctions(oldAsm, newAsm, funcNames, regions = [])
{
  let out = oldAsm;
  for(const name of funcNames) {
    const posOld = getFunctionStartEnd(out, name);
    const posNew = getFunctionStartEnd(newAsm, name);
    out = out.substring(0, posOld[0]) + newAsm.substring(posNew[0], posNew[1]) + out.substring(posOld[1]);
  }
  for(const region of regions) {
    const posNew = getRegionStartEnd(newAsm, region);
    if(!posNew)continue;
    const posOld = getRegionStartEnd(out, region);
    if(!posOld)throw new Error("Section " + region[0].trim() + " not found in output file!");
    out = out.substring(0, posOld[0]) + newAsm.substring(posNew[0], posNew[1]) + out.substring(posOld[1]);
  }
  return out;
}
/**
 * @param {RSPLConfig} config
 */
function normalizeConfig(config)
{
  if(config.rspqWrapper === undefined)config.rspqWrapper = true;
  if(config.optimize    === undefined)config.optimize = false;
  if(config.patchFunctions === undefined)config.patchFunctions = [];
}

/**
 * @param {string} source
 * @param {RSPLConfig} config
 * @param {function} updateCb
 */
export async function transpileSource(source, config, updateCb = undefined)
{
  source = stripComments(source);
  const parser = new nearly.Parser(grammar);

  //console.time("Preprocessor");
  const defines = {};
  if(config.defines) {
    for(const [key, value] of Object.entries(config.defines)) {
      defines[key] = {
        regex: new RegExp(`\\b${key}\\b`, "g"),
        value: value
      };
    }
  }

  const origins = [];
  source = preprocess(source, defines, config.fileLoader, origins);
  //console.timeEnd("Preprocessor");

  state.sourceLines = source.split("\n").map((l => l.trim()));
  state.sourceLinesRaw = source.split("\n");
  state.sourceOrigins = origins;
  //console.time("parser");
  const astList = parser.feed(source);
  //console.timeEnd("parser");

  if(astList.results.length > 1) {
    throw Error("Warning: ambiguous syntax!");
  }
  const ast = astList.results[0];
  ast.defines = defines;

  return await transpile(ast, updateCb, config);
}

/**
 * @param {AST} ast
 * @param {function} updateCb
 * @param {RSPLConfig} config
 */
export async function transpile(ast, updateCb, config = {})
{
  normalizeConfig(config);
  state.reset(config); // everything below reads the config from the state

  state.target = rspq;
  if(config.magma)state.target = magma;
  if(config.armips)state.target = armips;

  ast.state = astNormalizeState(ast);
  ast.uniforms = astNormalizeUniforms(ast);
  ast.attributes = astNormalizeAttributes(ast);
  validateMemory(ast, ast.states);

  ast.functions = astNormalizeFunctions(ast);
  const functionsAsm = ast2asm(ast);

  for(const func of functionsAsm) {
    normalizeASM(func);
  }

  let debugUnopt = {};

  const generateASM = () => {
    const {asm, debug, sizeDMEM, sizeIMEM} = writeASM(ast, functionsAsm);
  //console.timeEnd("writeASM");

    const usageImemPercent = sizeDMEM / 4096 * 100;
    //state.logInfo(`Total state size: ${sizeDMEM} bytes (${usageImemPercent.toFixed(2)}%)`);
    const useageDmemPercent = sizeIMEM / 4096 * 100;
    //state.logInfo(`Total text size: ${sizeIMEM} bytes (${useageDmemPercent.toFixed(2)}%)`);

    debug.lineDepMap = debugUnopt.lineDepMap;
    return {
      asm: asm.trimEnd(),
      asmUnoptimized,
      debug,
      warn: state.outWarn,
      info: state.outInfo,
      sizeDMEM, sizeIMEM,
    };
  };

  let asmUnoptimized = "";
  if(config.optimize)
  {
    // pre-generate the first version of the ASM to get line numbers
    for(const func of functionsAsm)
    {
      if(config.patchFunctions.length && !config.patchFunctions.includes(func.name))continue;

      writeASM(ast, functionsAsm);
      asmInitDeps(func);
      asmScanDeps(func); // debugging only
    }

    const resUnopt = writeASM(ast, functionsAsm);
    asmUnoptimized = resUnopt.asm;
    debugUnopt = resUnopt.debug;
    resetReorderStats();

    for(const func of functionsAsm)
    {
      if(config.patchFunctions.length && !config.patchFunctions.includes(func.name))continue;

      func.cyclesBefore = evalFunctionCost(func);
      asmOptimizePattern(func);
      if(func.asm.length > 0) {
        asmInitDeps(func);

        if(config.reorder)console.time("asmOptimize");
        await asmOptimize(func, updateCb ? (bestFunc) => {
          func.asm = structuredClone(bestFunc.asm);
          func.cyclesAfter = bestFunc.cyclesAfter;
          return updateCb(generateASM());
        } : undefined);
        if(config.reorder)console.timeEnd("asmOptimize");

        asmScanDeps(func); // debugging only
        func.cyclesAfter = evalFunctionCost(func);
      } else {
        func.cyclesAfter = 0;
      }
    }

    if(config.reorder) {
      console.log("==== Optimization Overview ====");
      let longestFuncName = functionsAsm.reduce((a, b) => a.name.length > b.name.length ? a : b).name.length;
      for(const func of functionsAsm) {
        if(config.patchFunctions.length && !config.patchFunctions.includes(func.name))continue;
        console.log(`- ${func.name.padEnd(longestFuncName, ' ')}: ${func.cyclesBefore.toString().padStart(4, ' ')}  -> ${func.cyclesAfter.toString().padStart(4, ' ')} cycles`);
      }
      console.log("===============================");
      printReorderStats();
    }
  } else if(config.debugInfo) {
    // When debugInfo is on but optimize is off, still run pattern
    // optimizations and cycle evaluation so the debug output contains
    // meaningful cycle counts.
    for(const func of functionsAsm) {
      if(config.patchFunctions.length && !config.patchFunctions.includes(func.name))continue;
      asmOptimizePattern(func);
      if(func.asm.length > 0) {
        asmInitDeps(func);
        func.cyclesAfter = evalFunctionCost(func);
      }
    }
  }

  return generateASM();
}
