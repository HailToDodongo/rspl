/**
* @copyright 2023 - Max Bebök
* @license Apache-2.0
*/
import {asm} from "../../intsructions/asmWriter.js";
import {REG} from "../../syntax/registers.js";
import state from "../../state.js";
import {invertBranchOp} from "../../operations/branch.js";
import {BRANCH_OPS, OP_FLAG_IS_BRANCH, OP_FLAG_IS_NOP} from "../asmScanDeps.js";
import {isGeneratedLabel} from "../labels.js";

const LINKED_BRANCH = {bltz: "bltzal", bgez: "bgezal"};

/**
 * If a branch has the form of: " if(cond)goto TARGET; "
 * It will result in:
 *   beq ... TEMP_LABEL  // inverted by default
 *   nop
 *   j TARGET
 *   nop
 *   TEMP_LABEL:
 *   ...
 *
 * We can invert the condition to avoid to jumps and a label.
 *
 * If the `j TARGET` is a `jal TARGET` instead, we can still apply this optimization.
 * However, a manual assignment of the return register is required.
 * Alternatively if bltz / bgez can be used we can directly jump.
 * If the code after the label returns (`jr $ra`) it becomes a tail-call.
 *
 * @param {ASMFunc} asmFunc
 */
export function branchJump(asmFunc)
{
  const lines = asmFunc.asm;
  for(let i=0; i<lines.length; ++i)
  {
    const line = lines[i];
    if((line.opFlags & OP_FLAG_IS_BRANCH) && line.op.startsWith("b"))
    {
      const labelTemp = line.args[line.args.length-1];
      const jumpOp = lines[i+2]?.op;

      if((lines[i+1]?.opFlags & OP_FLAG_IS_NOP) &&
          (jumpOp === "j" || jumpOp === "jal")   &&
        (lines[i+3]?.opFlags & OP_FLAG_IS_NOP) &&
         lines[i+4]?.label === labelTemp)
      {
        const labelTarget = lines[i+2].args[lines[i+2].args.length-1];
        // invert condition and patch label
        line.op = invertBranchOp(line.op);
        line.args[line.args.length-1] = labelTarget;

        // a user label counts as used: it may be a target outside this function
        const labelUsed = !isGeneratedLabel(asmFunc, labelTemp)
          || !!lines.find(l => BRANCH_OPS.includes(l.op) && l.args[l.args.length-1] === labelTemp);

        // if it was a jal, we need to manually assign the return register
        if(jumpOp === "jal") {
          const funcArgs = lines[i+2].funcArgs;
          lines.splice(i+2, 2); // remove jump, delay-slot
          line.funcArgs = funcArgs;

          let iNext = i+2;
          while(lines[iNext]?.label)++iNext;
          const isTailCall = lines[iNext]?.op === "jr" && lines[iNext].args[0] === REG.RA;

          if(isTailCall) {
            if(!labelUsed)lines.splice(i+2, 1); // remove temp-label
          } else if(LINKED_BRANCH[line.op]) {
            // the linked version sets the return to right after the delay-slot, which is the end label
            line.op = LINKED_BRANCH[line.op];
          } else {
            if(!line.labelEnd)state.throwError("Missing labelEnd for branch, this is a bug in RSPL, please let me know");
            lines.splice(i, 0, asm("ori", [REG.RA, REG.ZERO, line.labelEnd]));
          }
        } else {
          if(labelUsed) {
            lines.splice(i+2, 2); // remove jump, delay-slot
          } else {
            lines.splice(i+2, 3); // remove jump, delay-slot, temp-label
          }
        }

        i = Math.max(i-2, -1);
      }
    }

  }
}