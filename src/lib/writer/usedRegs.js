/**
* @copyright 2026 - Max Bebök
* @license Apache-2.0
*/
import {ASM_TYPE} from "../intsructions/asmWriter.js";
import {getTargetRegs, OP_FLAG_IS_BRANCH, OP_FLAG_IS_NOP} from "../optimizer/asmScanDeps.js";
import {REG, REGS_SCALAR, REGS_VECTOR} from "../syntax/registers.js";

const REGS_ALL = [...REGS_SCALAR, ...REGS_VECTOR];
const CALL_OPS = ["jal", "jalr", "bgezal", "bltzal"];

/**
 * Returns all registers a function writes to.
 * This includes functions called by it, as long as it's visible.
 * @param {ASMFunc} func
 * @param {ASMFunc[]} functionsAsm
 * @returns {string[]} array of reg names
 */
export function getUsedRegs(func, functionsAsm)
{
  const written = new Set();
  const funcScanned = new Set();

  const scan = block => 
  {
    if(funcScanned.has(block))return;
    funcScanned.add(block);

    for(const asm of block.asm) {
      if(asm.type === ASM_TYPE.INLINE) {
        // just assume all regs in ASM are written to
        const regs = [asm.op, ...asm.args].join(" ").match(/\$\w+/g) || [];
        for(const r of regs)written.add(r)
        continue;
      }

      if(asm.type !== ASM_TYPE.OP)continue;
      if(asm.opFlags & OP_FLAG_IS_NOP)continue;

      for(const reg of getTargetRegs(asm)) {
        written.add((reg+"").split(".")[0]);
      }

      if(CALL_OPS.includes(asm.op)) {
        written.add(REG.RA);
      }

      if(asm.opFlags & OP_FLAG_IS_BRANCH) 
      {
        const target = asm.args[asm.args.length-1];
        const targetBlock = functionsAsm.find(f => f.type === "function" && f.name === target);
        if(targetBlock)scan(targetBlock);
      }
    }
  };

  scan(func);

  written.delete(REG.ZERO); // optimized away later

  // remove non register writes (e.g. ACC)
  return REGS_ALL.filter(reg => written.has(reg));
}
