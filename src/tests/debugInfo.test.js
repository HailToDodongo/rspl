import {transpileSource} from "../lib/transpiler";

const CONF = {rspqWrapper: false, debugInfo: true};

describe('Debug Info', () => {

  test('Basic operations', async () => {
    const {asm, warn} = await transpileSource(`function test() {
      u32 a = 0;
      a += 42;
    }`, CONF);

    expect(warn).toBe("");
    expect(asm).toBe(`test: ## Regs: $t0
  or $t0, $zero, $zero                               ## L:2    |      ^ | u32 a = 0;
  addiu $t0, $t0, 42                                 ## L:3    |      2 | a += 42;
  jr $ra                                             ## L:4    |      3 | }
  nop                                                ## L:4    |     *5 | }`);
  });

  test('@Tag annotation prefix on instruction', async () => {
    const {asm, warn} = await transpileSource(`function test() {
      u32 a;
      @Tag("Foo") a = 1;
    }`, CONF);

    expect(warn).toBe("");
    expect(asm).toBe(`test: ## Regs: $t0
  TAG_Foo: addiu $t0, $zero, 1                                ## L:3    |      ^ | @Tag("Foo") a = 1;
  jr $ra                                             ## L:4    |      2 | }
  nop                                                ## L:4    |     *4 | }`);
  });

  test('@Tag annotation on label (used label keeps tag)', async () => {
    // Use goto so the label is referenced and not deduped
    const {asm, warn} = await transpileSource(`function test() {
      @Tag("Start") LOOP:
      u32 a = 1;
      goto LOOP;
    }`, CONF);

    expect(warn).toBe("");
    expect(asm).toBe(`test: ## Regs: $t0
  TAG_Start: LOOP:
  addiu $t0, $zero, 1                                ## L:3    |      1 | u32 a = 1;
  j LOOP                                             ## L:4    |      2 | goto LOOP;
  nop                                                ## L:4    |     *4 | goto LOOP;`);
  });

  test('Transpose builtin shares line and barrier info', async () => {
    const {asm, warn} = await transpileSource(`function test() {
      vec16<$v08> v0;
      u16 buff;
      v0 = transpose(v0, buff, 4, 4);
    }`, CONF);

    expect(warn).toBe("");
    expect(asm).toBe(`test: ## Regs: $v08, $v09, $v10, $v11, $v12, $v13, $v14, $v15
  stv $v08, 2, 16, $t0                               ## L:4    |      ^ | v0 = transpose(v0, buff, 4, 4); ## Barrier: 0x1
  stv $v08, 4, 32, $t0                               ## L:4    |      2 | v0 = transpose(v0, buff, 4, 4); ## Barrier: 0x1
  stv $v08, 6, 48, $t0                               ## L:4    |      3 | v0 = transpose(v0, buff, 4, 4); ## Barrier: 0x1
  stv $v08, 10, 80, $t0                              ## L:4    |      4 | v0 = transpose(v0, buff, 4, 4); ## Barrier: 0x1
  stv $v08, 12, 96, $t0                              ## L:4    |      5 | v0 = transpose(v0, buff, 4, 4); ## Barrier: 0x1
  stv $v08, 14, 112, $t0                             ## L:4    |      6 | v0 = transpose(v0, buff, 4, 4); ## Barrier: 0x1
  ltv $v08, 14, 16, $t0                              ## L:4    |      7 | v0 = transpose(v0, buff, 4, 4); ## Barrier: 0x1
  ltv $v08, 12, 32, $t0                              ## L:4    |      8 | v0 = transpose(v0, buff, 4, 4); ## Barrier: 0x1
  ltv $v08, 10, 48, $t0                              ## L:4    |      9 | v0 = transpose(v0, buff, 4, 4); ## Barrier: 0x1
  ltv $v08, 6, 80, $t0                               ## L:4    |     10 | v0 = transpose(v0, buff, 4, 4); ## Barrier: 0x1
  ltv $v08, 4, 96, $t0                               ## L:4    |     11 | v0 = transpose(v0, buff, 4, 4); ## Barrier: 0x1
  ltv $v08, 2, 112, $t0                              ## L:4    |     12 | v0 = transpose(v0, buff, 4, 4); ## Barrier: 0x1
  jr $ra                                             ## L:5    |     13 | }
  nop                                                ## L:5    |    *15 | }`);
  });

  test('Debug info disabled produces no padding or comments', async () => {
    const {asm, warn} = await transpileSource(`function test() {
      u32 a = 0;
    }`, {rspqWrapper: false, debugInfo: false});

    expect(warn).toBe("");
    expect(asm).toBe(`test:
  or $t0, $zero, $zero
  jr $ra
  nop`);
  });


  const getLabel = async (src, name, conf = CONF) => {
    const {asm} = await transpileSource(src, conf);
    return asm.split("\n").find(line => line.startsWith(name + ":"));
  };

  test('Written regs', async () => {
    expect(await getLabel(`function test(u32<$s1> ptr, vec16<$v05> a) {
      vec16<$v03> b = a + a;
      u32<$t3> x = load(ptr);
    }`, "test")).toBe("test: ## Regs: $t3, $v03");
  });

  test('Written regs - empty', async () => {
    expect(await getLabel(`function test() {}`, "test")).toBe("test:");
  });

  test('Written regs - function calls', async () => {
    const src = `
      function inner() { u32<$t5> a = 1; other(); }
      function other() { u32<$t6> a = 1; inner(); }
      function leaf() { u32<$t7> a = 1; }
      function test() { u32<$t0> a = 1; inner(); }`;
    expect(await getLabel(src, "test")).toBe("test: ## Regs: $t0, $t5, $t6, $ra");
    expect(await getLabel(src, "leaf")).toBe("leaf: ## Regs: $t7");
  });

  test('Written regs - ASM', async () => {
    expect(await getLabel(`function test() { asm("mtc2 $s3, $v07.e0"); }`, "test"))
      .toBe("test: ## Regs: $s3, $v07");
  });

  test('Written regs - commands', async () => {
    expect(await getLabel(`command<0> test(u32 a) { a += 1; }`, "test")).toBe("test:");
  });

  test('Written regs - strip comments', async () => {
    expect(await getLabel(`function test() { u32 a = 1; }`, "test", {...CONF, armips: true}))
      .toBe("test: // Regs: $t0");
  });
});
