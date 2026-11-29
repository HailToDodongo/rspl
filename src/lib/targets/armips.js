/**
* @copyright 2026 - Max Bebök
* @license Apache-2.0
*/
import { TYPE_ALIGNMENT, TYPE_ASM_DEF, TYPE_SIZE } from '../dataTypes/dataTypes';
import { LOAD_OPS_SCALAR, LOAD_OPS_VECTOR, STORE_OPS } from '../optimizer/asmScanDeps';
import {getAsmLabels, getTagLabel} from '../writer/utils';
import {isGeneratedLabel} from '../optimizer/labels';
import state from '../state.js';

// vector loads/stores that have the "reg[element], offset(base)" syntax
const MEM_OPS_VECTOR = [...LOAD_OPS_VECTOR, ...STORE_OPS.filter(op => op.length === 3 && op.endsWith("v"))];
// scalar loads/stores always need a base register
const MEM_OPS_SCALAR = [...LOAD_OPS_SCALAR, ...STORE_OPS.filter(op => op.length === 2)];
const HAS_BASE_REG = /\(\$\w+\)$/;

const ELEMENT_MAP = {
  v: "",
  q0: "[0q]", q1: "[1q]",
  h0: "[0h]", h1: "[1h]", h2: "[2h]", h3: "[3h]",
  e0: "[0]", e1: "[1]", e2: "[2]", e3: "[3]",
  e4: "[4]", e5: "[5]", e6: "[6]", e7: "[7]",
};

// See: https://github.com/Kingcom/armips/blob/62adab4ef30da765f5cf22a451eb08a59c54dc8b/Archs/MIPS/MipsParser.cpp#L103
// vsar selects the accumulator part through the element field (8, 9, 10)
const ACC_ELEMENT = {COP2_ACC_HI: 0, COP2_ACC_MD: 1, COP2_ACC_LO: 2};

const COP0_REG = {
  COP0_DMA_SPADDR:   "sp_mem_addr",  // 0
  COP0_DMA_RAMADDR:  "sp_dram_addr", // 1
  COP0_DMA_READ:     "sp_rd_len",    // 2
  COP0_DMA_WRITE:    "sp_wr_len",    // 3
  COP0_SP_STATUS:    "sp_status",    // 4
  COP0_DMA_FULL:     "sp_dma_full",  // 5
  COP0_DMA_BUSY:     "sp_dma_busy",  // 6
  COP0_SEMAPHORE:    "sp_semaphore", // 7
  COP0_DP_START:     "dpc_start",    // 8
  COP0_DP_END:       "dpc_end",      // 9
  COP0_DP_CURRENT:   "dpc_current",  // 10
  COP0_DP_STATUS:    "dpc_status",   // 11
  COP0_DP_CLOCK:     "dpc_clock",    // 12
  COP0_DP_BUSY:      "dpc_bufbusy",  // 13
  COP0_DP_PIPE_BUSY: "dpc_pipebusy", // 14
  COP0_DP_TMEM_BUSY: "dpc_tmem",     // 15
};

/**
 * map lanes to armips "$v01.e0" => "$v01[0]"
 * @param {string} arg
 * @returns {string}
 */
function elementArg(arg)
{
  if(typeof arg !== "string" || !arg.startsWith("$") || !arg.includes("."))return arg;
  const [reg, element] = arg.split(".");
  const mapped = ELEMENT_MAP[element];
  if(mapped === undefined)state.throwError(`Unknown vector element '${element}' in '${arg}'!`);
  return reg + mapped;
}

/**
 * mtc2/mfc2 use a byte offset for the lane index
 * @param {string} arg vector register with optional ".e?" lane
 * @returns {string}
 */
function laneByteArg(arg)
{
  if(!arg.includes("."))return arg;
  const [reg, element] = arg.split(".");
  const lane = /^e[0-7]$/.test(element) ? parseInt(element[1]) : undefined;
  if(lane === undefined)state.throwError(`Lane '${element}' in '${arg}' must be a single element!`);
  return `${reg}[${lane * 2}]`;
}

function writeStateVar(stateVar, writeLines) {
  const arraySize = stateVar.arraySize.reduce((a, b) => a * b, 1) || 1;
  const byteSize = TYPE_SIZE[stateVar.varType] * arraySize;
  // armips aligns in bytes
  let align = 1 << TYPE_ALIGNMENT[stateVar.varType];
  if(stateVar.align !== 0) {
    align = stateVar.align;
  }

  const values = stateVar.value || [];

  if(align > 0) {
    writeLines(`    .align ${align}`);
  }

  if(values.length === 0) {
    writeLines(`    ${stateVar.varName}: .fill ${byteSize},0`);
  } else {
    const asmType = TYPE_ASM_DEF[stateVar.varType];
    const data = new Array(asmType.count * arraySize).fill(0);
    if(values.length > data.length) {
      state.throwError(`Too many initializers for '${stateVar.varName}' (${values.length} > ${data.length})`, stateVar);
    }
    for(let i=0; i<values.length; ++i) {
      data[i] = values[i];
    }
    writeLines(`    ${stateVar.varName}: .${asmType.typeArmips} ${data.join(", ")}`);
  }
  return byteSize;
}

function writeHeader(ast, functionsAsm, writeLines) 
{
  const name = state.config.outputName || "rsp";
  writeLines(['', ".rsp", `.create "${name}.dmem", 0x0000`]);

  let totalSaveByteSize = 0;
  writeLines("  STATE_MEM_START:");

  for(const stateVar of ast.state) {
    if(stateVar.extern)continue;
    totalSaveByteSize += writeStateVar(stateVar, writeLines);
  }

  writeLines("  STATE_MEM_END:");

  if(ast.stateData.length > 0) {
    writeLines("");
    for(const tmpVar of ast.stateData) {
      if(tmpVar.extern)continue;
      totalSaveByteSize += writeStateVar(tmpVar, writeLines);
    }
  }

  if(ast.stateBss.length > 0) {
    writeLines("");
    writeLines("  TEMP_STATE_MEM_START:");
    for(const tmpVar of ast.stateBss) {
      if(tmpVar.extern)continue;
      totalSaveByteSize += writeStateVar(tmpVar, writeLines);
    }
    writeLines("  TEMP_STATE_MEM_END:");
  }

  writeLines([
    '.close', '',
    `.create "${name}.imem", 0x1000`,
    "OVERLAY_CODE_START:",
    ""
  ]);

  return totalSaveByteSize;
}

/**
 * Lets armips generate a C header with the addresses of all memory variables and functions/commands
 * @param {AST} ast
 * @param {ASMFunc[]} functionsAsm
 * @param {WriteLines} writeLines
 */
function writeFooter(ast, functionsAsm, writeLines)
{
  const name = state.config.outputName || "rsp";
  const varNames = vars => vars.filter(v => !v.extern).map(v => v.varName);

  const symbols = ["STATE_MEM_START", ...varNames(ast.state), "STATE_MEM_END", ...varNames(ast.stateData)];
  if(ast.stateBss.length > 0) {
    symbols.push("TEMP_STATE_MEM_START", ...varNames(ast.stateBss), "TEMP_STATE_MEM_END");
  }

  symbols.push("OVERLAY_CODE_START");
  for(const func of functionsAsm) {
    if(!["function", "command"].includes(func.type) || func.asm.length === 0)continue;
    symbols.push(func.name);
    // labels and tags written by the user, the generated labels are internal
    for(const asm of func.asm) {
      if(asm.label && !isGeneratedLabel(func, asm.label))symbols.push(asm.label);
      const tag = getTagLabel(asm);
      if(tag && !symbols.includes(tag))symbols.push(tag);
    }
  }
  symbols.push("OVERLAY_CODE_END");

  const width = Math.max(...symbols.map(s => s.length), 0);

  writeLines([`.create "${name}.h", 0`]);
  for(const sym of [...new Set(symbols)]) {
    writeLines(`  .ascii "  constexpr uint32_t ${sym.padEnd(width)} = 0x", tohex(${sym}, 4), ";", 10`);
  }
  writeLines([".close", ""]);
}

/**
 * @param {string} label 
 * @param {number} offset 
 * @returns {string}
 */
function labelAddr(label, offset = 0)
{
  offset = parseInt(offset) || 0;
  if(offset != 0) {
    return `lo(${label} ${offset < 0 ? "" : "+"} ${offset})`;
  }
  return `lo(${label})`;
}

/**
 * @param {ASM} asm
 * @returns {string}
 */
function writeInstr(asm) 
{
  let args = "";
  const a = asm.args;
  if(a)
  {
    if(MEM_OPS_VECTOR.includes(asm.op)) {
      args = `${a[0]}[${a[1]}], ${a[2]}(${a[3]})`;
    } else if(MEM_OPS_SCALAR.includes(asm.op) && !HAS_BASE_REG.test(a[1])) {
      args = `${a[0]}, ${a[1]}($zero)`;
    } else if(asm.op === "mtc2" || asm.op === "mfc2") {
      args = `${a[0]}, ${laneByteArg(a[1])}`;
    } else if(asm.op === "vsar") {
      const acc = ACC_ELEMENT[a[1]];
      if(acc === undefined)state.throwError(`Unknown accumulator part '${a[1]}'!`);
      args = `${a[0]}, $v00, $v00[${acc}]`;
    } else if(asm.op === "mtc0" || asm.op === "mfc0") {
      const reg = COP0_REG[a[1]];
      if(!reg)state.throwError(`Unknown COP0 register '${a[1]}'!`);
      args = `${a[0]}, ${reg}`;
    } else {
      args = a.map(elementArg).join(", ");
    }
  }

  return getAsmLabels(asm) + asm.op + ' ' + args;
}

/** @type {Target} */
const target = {
  writeHeader,
  labelAddr,
  writeInstr,
  labelQueue: 'Queue',
  writeFooter,
  alignDirective: (bytes) => `.align ${bytes}`,
  cmdArgRegs: 2,
  // $gp points to the start of the current command
  cmdArgAddr: (offset) => `${offset}`,
  patchRegions: () => {
    const name = state.config.outputName || "rsp";
    return [
      [`\n.create "${name}.dmem"`, "\n.close"],
      [`\n.create "${name}.h"`, "\n.close"],
    ];
  },
};
export default target;
