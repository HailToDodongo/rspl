# RSPL - Documentation
<a href="../../Readme.md" target="_blank">Download Markdown</a>

This project provides tools for a high-level RSP language which can be transpiled into assembly in text form.<br>
The output is a completely functional overlay usable by libdragon.

RSPL is intended to be a simple language staying close to the hardware/ASM instructions, while proving a GLSL-like "swizzle" syntax to make use of the vector/lane instructions on the RSP.

While it may look like C / GLSL, the syntax/behaviour is quite different.<br>
Here are a few noteworthy differences:
- Variables only exist in registers
- Memory access is explicit (e.g. with the use of `load()` / `store()`)
- Statements only allow one "computation" (`a = b + 2` is ok, `a = (b * 2 ) + 4` is not)
- Computations have no inherent value, they always assign to a variable in the end.
- Builtin functions are aware of the whole expression, allowing for "return-type overloading"

Further details can be found in the following sections.

## File Layout

An RSPL file contains three sections, an optional state section at the start,<br>
includes, and zero or more functions after that.

The state section can allocate memory which gets saved across overlay-switches.<br>
While functions can implement the actual code and register themselves as commands to libdragon.

An include, currently only for raw assembly files, can be added to the very beginning or end of a file.

This is what a simple file could look like:
```C
include "rsp_queue.inc"

state {
  vec16 SCREEN_SIZE_VEC;
}

command<0> T3DCmd_SetScreenSize(u32 unused, u32 sizeXY)
{
  u32 sizeX = sizeXY >> 16;
  u32 sizeY = sizeXY & 0xFFFF;

  vec16 screenSize;
  screenSize.x = sizeX;
  screenSize.y = sizeY;
  store(screenSize, SCREEN_SIZE_VEC);
}

```

## Types
Both the state definition and variables in the actual code have to declare their types, similar to C.<br>
There is currently no way to define custom or compound types (e.g. structs).<br>
Types can be put into two categories: scalar-types and vector-types.<br>

This means that there is a strict separation of scalar and vector instructions, except statements that are used to transfer data between the two.

Here is a list of all available types:
- Scalar: `u8`, `s8`, `u16`, `s16`, `u32`, `s32`
- Vector: `vec16`, `vec32`

Like with C, the emitted instructions for operations are dependent on the types involved.

### `vec32`
One special case is the type `vec32`, which is assumed to be a 16.16 32-bit vector.<br>
This means it's the only type split across two registers, where the first one contains the integer part and the second one the fractional part.<br>
Any operation with that type takes this into account, any special behaviour will be documented.

## State
In order to have memory that persists across overlay switches, one or more state sections have to be defined.<br>
This is done by using the `state`/`data`/`bss` keyword, followed by a block inside curly-brackets.<br>
Inside the block, labels with types and an optional array-size can be declared.<br>

As an example:
```c++
state {
  extern u32 RDPQ_CMD_STAGING;
  
  vec32 MAT_MODEL_DATA[8][2];
  u32 CURRENT_MAT_ADDR = {42};
}
```
As seen in the first entry, it's possible to declare external labels, which will be resolved at compile-time.<br>
This can be used for dependencies defined in assembly files (e.g. from `rsp_queue.inc`).<br>
External labels don't take up any extra space in the overlay.

Labels can have initial values, which must be specified in curly-brackets.<br>
For scalar types, this can be a single value, for vectors it must be a list of values.<br>
Any value left-out will be initialized to `0`.<br>

### Temporary state
The `state` section will persist across overlay-switches, meaning it will be saved/restored.<br>
For data that doesn't need to be saved, you can use the `data`/`bss` section.<br>

Values inside `data` can have an initial value that will get restored after a switch.<br>
Modifying them is allowed, but may not persist across commands.<br>

Similarly, `bss` is a section that will NOT be initialized and is not saved/restored.<br>
Meaning for any given command you run, those values will be in an undefined state.<br>

## Variables
To access registers, variables must be used.<br>
You can think of them as just aliases for registers, they have no runtime overhead.<br>
Additionally they provide the ability to have transpile-time checks.

You can declare a variable like that:
```c++
u32<$t0> myVar;
u8 alsoMyVar;
vec32 aVectorVar;
```
In the declaration it's possible to either specify a register directly (useful for function-calls with arguments), or let the transpiler choose one.<br>
The latter should be preferred whenever possible.<br>
Automatic allocation of registers happens in a fixed order, choosing the first free register.

A `vec32` occupies two registers: the integer half and the fraction half.<br>
By default the fraction half is the register right after the integer one, but both
can be named explicitly, which lets the two halves live in **any** two registers:
```c++
vec32<$v05, $v12> tmp; // integer half in $v05, fraction half in $v12
vec32<$v05> alsoFine;  // fraction half is $v06
```
This is useful under register pressure, where two free registers are often
available but not next to each other. Both registers are reserved for the
variable, and `undef` releases both.

### `alias(...)`
A register slot can also be written as `alias(otherVar)`, which **borrows** the
register that variable already lives in instead of claiming a free one:
```c++
vec16 fogScaleOffset, pos;
vec32<alias(fogScaleOffset), alias(pos)> invW; // no register of its own
invW.w = invert_half(posClip).w;               // writes only lane w of both
```
Nothing is reserved: the registers stay owned by `fogScaleOffset` and `pos`, so
the allocator still sees them as taken and `undef invW` frees nothing.<br>
It works for any type, and slots can be mixed (`vec32<$v05, alias(pos)>`):
```c++
vec16<alias(foo)> renamed;         // second name for the same register
vec16<alias(bigVec:ufract)> half;  // name a vec32's fraction half
u32<alias(ptr)> p2;                // scalars too
```
Aliasing a whole `vec32` is rejected as ambiguous &mdash; pick a half with
`:sint` / `:ufract`.<br>

**This is unchecked.** Only the `vrcp`/`vrcph`/`vrcpl`/`vrsq`/`vmov` family (so
`invert_half`, `invert_half_sqrt`, lane assignment) writes a single lane; every
other vector operation writes **all 8 lanes** and will destroy whatever the host
variables held. Use it only where you know the lanes you touch are free.<br>
`undef` on a variable that an alias still points at is an error, so a borrowed
register cannot silently return to the allocator.

To manually un-declare a variable, you can use the `undef` keyword.<br>
Multiple variables can be un-declared in a single statement by separating them with commas.
```c++
u32<$t0> myVar;
u32 varA, varB;
undef myVar;
undef varA, varB;
myVar += 1; // <- ERROR: no longer in scope
```
There is no runtime overhead to un-declaring variables.

### Global variables
Variables can also be declared at the top of a file, outside of any function (before/between the `state` sections).<br>
This permanently pins the given register: it is visible in every function, the automatic register allocation will never hand it out, and it cannot be `undef`'d.<br>
Use this for values you know are global and shared across functions, instead of re-pinning the same register locally in each one.

A register must be specified explicitly, one variable per statement, and no initializer is allowed (no code runs at file scope):
```c++
include "rsp_queue.inc"

u32<$k0> globCounter;    // pinned in every function
vec16<$v27> globVec;     // vector registers work too (vec32 pins two)
const u32<$k1> globRead; // const: any write is an error

state { ... }

function funcA() {
  globCounter += 1;      // same register everywhere
}
```
Declaring a local variable or function argument on a register held by a global variable is an error.

### Scope
RSPL has a concept of scopes which, similar to C, refers to a block of code inside curly-brackets.<br>
This only limits the visibly/lifetime of variable declarations.<br>
There is no runtime overhead or cost associated with scopes.

As an example:
```c++
u32 varA;
{
    u32 varB;
    varA = 42; // <- OK
}
varB = 42; // <- Error, no longer in scope
```

The main use is to efficiently manage registers, since once out of scope, they are free to be re-used again.
Note that calling a macro (explained later), creates an implicit scope for that exact reason.

### Const
Variables can be declared as const, allowing them to be initialized once, and then preventing any further writes.<br>
This can be done by using the `const` keyword at the declaration.<br>
Example:
```c++
const u32 a,b;
const u32 c = a + b; // <- OK
c += 10; // <- ERROR
```

## Statements
Code consists of a collection of statements.<br>
A Statement can be a variable declaration, function call, calculation or control-structure.<br>
As an example:
```c++
u32 a, b, address;
a = 10;
b = a + a;
if(a > 10) {
    a = load(address);
}
```
Nothing surprising here, just like with most other languages.<br/>
There is however a limitation: you can only write one expression/calculation per statement.<br/>
For example:
```c++
u32 a = b + 5; // <- OK
a += 3;        // <- OK  
a = load(b);   // <- OK

u32 a = b + 5 + 2; // <- ERROR
a += b + 3;        // <- ERROR
a = load(b) - 2;   // <- ERROR
```
By extension, grouping calculations in parentheses is also not allowed.<br>

For control-flow, there are `if`-statements and `while`-loops.<br>
They also only support one expression for handling the condition.<br>
Examples:
```c++
u32 a;

if(a > 10)a = 10;

if(a != 10) {
    a = 10;
} else {
    a = 20;
}

while(a > 20) {
  a -= 1;
  if(a == 5)break;
}
```

Labels in combination with `goto` are supported too:<br>
```c++
u32 a;

LabelA:
a += 10;
goto LabelA;
```

For exiting commands specifically, there is the `exit` statement.<br>
This can be used inside commands, functions and macros to stop the execution and return to the command queue code.<br>
```c++
function test() {
  exit; // returns to 
}
```

If you only want to return from a function, you can also use `return`<br>
Inside of a `command` is is the same as `exit`.<br>
Return-values are not supported.<br>

```c++
function test(u32 a) {
  if(a == 0)return;
  a += 1;
}
```

### Swizzle
For vector types, there is a syntax-feature called "swizzle" which you may know from GLSL.<br>
This allows to specify one or more lanes/components of a vector.<br>
What swizzle you can actually use is heavily dependent on the statement, this is a hardware limitation.<br>
There are however error messages when a swizzle is incompatible with a certain statement.

One main difference to GLSL is that vectors always have 8 components, not 4.<br>
This is because the RSP uses 8 lanes for its registers.<br>
They are referred to, in order, as `x`, `y`, `z`, `w`, `X`, `Y`, `Z`, `W`.<br>
Depending on the statement, you can use specific combinations of those:<br>
- `xy`, `zw`, `XY`, `ZW`
- `xyzw`, `XYZW`
- `xxzzXXZZ`, `yywwYYWW`, `xxxxXXXX`, `yyyyYYYY`, `zzzzZZZZ`, `wwwwWWWW`
- `xxxxxxxx`, `yyyyyyyy`, `zzzzzzzz`, `wwwwwwww`
- `XXXXXXXX`, `YYYYYYYY`, `ZZZZZZZZ`, `WWWWWWWW`
- `xyzwxyzw`

As an example:
```c++
vec32 a,b,c;
a.y = 1.25; // assign 1.25 as a fixed-point to the second lane
a.x = b.z; // single-lane assignment

// This does: b: xyzwXYZW *
//            c: yyyyYYYY
a = b * c.yyyyYYYY;

u32 address;
store(a.xy, address); // stores the first two lanes to memory
```

Alternatively, elements can be accessed by their index, starting from 0.<br>
The syntax is the same, mapping each number to the corresponding letter.<br>
For example, these statements are equivalent:
```c++
a.x = b.y;
a.0 = b.1;

a += b.yywwYYWW;
a += b.11335577;
```

### Cast
RSPL comes with a unified cast and partial-access syntax, specified by a colon (`:`) and type.<br>
This works for both scalar and vector types.<br>

#### Scalar
You can treat scalar values as different types, for example during a load and store:
```c++
u32 a, address;
a:u8 = load(address); // load unsigned 8-bit value
store(a:u16, address); // store back as 16-bit value
```
Allowed cast types: `u8`, `s8`, `u16`, `s16`, `u32`, `s32`

#### Vector
For vector types, this allows you to partially access the integer or fraction part of a `vec32`.<br>
Using it on a `vec16` is also safe, and usually affects how it will be treated by 32-bit operations and assignments.<br> 

Allowed cast types: `sint`, `uint`, `sfract`, `ufract`.

For example, here is a partial load and store:
```c++
u32 address;
vec32 res;
res:sint = load(address); // load only integer part, fraction stays intact
store(res:ufract, address); // store only fraction part
```
This can also be combined with swizzling:
```c++
u32 address;
vec32 res;
res:sint.xy = load(address).xy; // load only first two lanes of integer part
store(res:ufract.XY, address); // only store upper two lanes of fraction part
```
Assignment can also make use of it, in all combinations:
```c++
vec32 a, b;
a:sint = b; // assign only integer part, leave fraction intact
a = b:sint; // assign only integer part, zero out fraction
a:ufract = b:ufract; // assign fraction to fraction, leave integer intact
```
As well as operations:
```c++
vec32 a, b;
a += b:sint; // only add an integer, leave fraction unchanged
vec16 fA, fB; // assumed to be a s0.15 fixed-point
fA += fB:sfract; // only add fraction, forcing a signed addition
```
While you can set a cast on all variables of an expression (if supported),<br/>
the main deciding factor is the destination variable.<br/>
If the destination variable has a cast, but one of the source variables doesn't, it will add a cast automatically.<br/>
For example:
```c++
vec16 a, b;
a:sfract = a * b; // assumes that 'a' & 'b' are 'sfract' too. (using 'vmulf')
a:ufract = a * b; // assumes that 'a' & 'b' are 'ufract' too. (using 'vmulu')
```

As a shorthand, a cast can be specified at a variable declaration if it's using a calculation.<br>
For example:
```c++
vec16 a, b;
vec16 varA:sfract = a * b; // <- OK, assumes sfract multiplication
vec16 varB:sfract; // <- ERROR
``` 

## Functions
Functions exist in 3 different forms, specified by a keyword: `function`, `command`, `macro`.

### `function`
A `function` is what you would expect: it's a section of code starting after a label (same as the function-name).<br>
At the end it will do a `jr $ra` to return to the caller.<br>
It can be called directly like in C, for example: `test();`.<br>
Functions can contain arguments, they are however purely a hint for the transpiler, as they don't actually do anything assembly-wise.<br>
Writing code like this `function test(u32<$t0> a){}` is the same as writing `function test(){ u32<$t0> a; }`.<br>
The first version should be preferred however, as it allows for checks if the arguments "passed into" the function have matching registers.<br>
For example the call
```c++
u32<$t5> b;
test(b);
```
with the function from before would throw an error, since the register doesn't match up.<br>
Same as for the definition, passing a variable into a function doesn't do anything other than a check at transpile-time.

One exception to this is if you pass a literal value into a function (only works for scalars).<br>
This will cause the value to be loaded into the register first, using the shortest amount of instructions.<br>

You are also able to declare external function by not providing an implementation.<br>
This is intended to bridge the gap between RSPL and code in assembly.<br>
For example:
```c++
function RDPQ_Send(u32<$s4> buffStart, u32<$s3> buffEnd);
```

### `command`
Commands are mostly identical to functions.<br>
They do however cause the function to be registered as a command in the overlay.<br>
For that, you need to specify the command ID/index like so: `command<4> my_command() { ... }`. <br>
The other difference is that the jump at the end will return to libdragons command queue.<br>

As for arguments, the first 4 can omit the register declaration since they are assumed to be `$a0` to `$a3`.<br>
Anything beyond that needs a register, and will cause an instruction to be emitted which loads them from memory.<br>
With `--armips` only the first 2 arguments are in registers, the rest is loaded relative to `$gp`, which points to the start of the command.<br>
A command could look like this:
```c++
command<3> Cmd_MatrixRead(u32 _, u32 addressMat)
{
  dma_out(MAT_PROJ_DATA, addressMat);
}
```

### `macro`
Macros are again similar to functions, they are however always inlined.<br>
Meaning any "call" will in actuality just copy-paste their contents into the place where it was called from.<br>
This happens in its own scope, so any new variable will only be valid inside the macro.<br>
It will honor the register-allocations of the caller.<br>
Since it's inlined, arguments don't have a defined register, and will use whatever is passed in.<br>

Using macros should be preferred when possible to avoid jumps, and to have better register allocations.<br>
A macro could look like this:
```c++
macro loadCurrentMat(vec32 mat0, vec32 mat1, vec32 mat2, vec32 mat3)
{
  u32 address = load(CURRENT_MAT_ADDR);
  mat0 = load(address, 0x00).xyzwxyzw;
  mat1 = load(address, 0x10).xyzwxyzw;
  mat2 = load(address, 0x20).xyzwxyzw;
  mat3 = load(address, 0x30).xyzwxyzw;
}
```

#### Local macros
Macros can also be declared inside `command`s, `function`s and other macros, acting as a force-inlined lambda.<br>
This is useful for repeating a block of code multiple times without a runtime call, e.g. for loop de-phasing.<br>

A local macro is callable after its declaration, until the end of the enclosing scope.<br>
Its body is resolved at the calling site, so it can access any variable visible there, even ones declared after the macro itself.<br>
Local macros shadow global macros of the same name.

Example:
```c++
command<0> Cmd_Process(u32 addr, u32 count)
{
  u32 ptr = addr;

  macro step(vec16 v) {
    v = load(ptr);
    v = v +* v.x;
    store(v, ptr);
    ptr += 0x10;
  }

  vec16 a, b;
  step(a); // both calls inline the body,
  step(b); // 'ptr' is picked up from this scope
}
```

## Scalar operations
The following operations are available for scalar types:
- Arithmetic: `+`, `-`, `*`, `/`, `<<`, `>>`
- Bitwise: `&`, `|`, `^`, `~`, `>>>`
- Assignment: `=`
- Compare: `<`, `>`, `<=`, `>=`, `==`, `!=`

Note: `*` and `/` is only supported with `2^x` contants (which use a shift instead).<br>
This is a hardware limitation.<br>
The shorthand operators for all (e.g. `+=`) are also available.

The right-shift instruction `>>` will by default decide between an arithmetic or logical shift based on the data-type.<br>
If you want to force a logical shift, you can use the `>>>` operator.<br>
Note that the automatic detection of the type is not available for vector operations.

A compare stores `1` or `0` into the target and decides between a signed and unsigned compare by the type of the left side.<br>
`<` and `>` take one instruction, the other operators need one more.

```c++
u32 a, b;
u8 res = a < b;
res = a >= 10;
res = a == b;
```

Inside `if`-statements, you have to use one of the following comparison-operators:
- `==`, `!=`, `>`, `<`, `>=`, `<=`

Example:
```c++
u32 a, b, c;
a = b - c;
a = b * 2;
if(a > 10) {
    c += 10;
} else {
    c = a ^ b;
}
```

## Vector operations
The following operations are available for vector types:
- Arithmetic: `+`, `-`, `*`, `+*`, `<<`, `>>`
- Bitwise: `&`, `|`, `^`, `~`, `>>>`
- Assignment: `=`
- Compare: `<`, `>=`, `==`, `!=`
- Ternary: `?:`

Note: Division is not supported in hardware, it is usually implemented using multiplication with the inverse.<br>
For the inverse (`1/x`), take a look at the `invert_half()` builtin.<br>

Right shifts are available in two versions, `>>` and `>>>`.<br>
By default, all shifts are arithmetic, but you can force a logical shift by using `>>>`.<br>

Due to the hardware using an accumulator for multiplication, there is a special operator `+*`.<br>
This keeps the accumulator intact, allowing for multiple mul.+add. in a row.<br>
As an example, you can use this to perform a matrix-vector multiplication:<br>
```c++
macro matMulVec(vec32 mat0, vec32 mat1, vec32 mat2, vec32 mat3, vec16 vec, vec32 out) {
  out = mat0  * vec.xxxxXXXX;
  out = mat1 +* vec.yyyyYYYY;
  out = mat2 +* vec.zzzzZZZZ;
  out = mat3 +* vec.wwwwWWWW;
}
```
For basic operations, the usage is identical to scalars.<br>

### Compare
In contrast to scalars, vectors have special comparison operators, only usable outside of `if`-statements.<br>
These act like simple ternary/select instructions by first comparing the two vectors, and then storing the matching value in the destination.<br>
To use different values than the ones used in the comparison, you can use the `select()` builtin.<br>
Internally, comparisons keep the result stored in the `VCC_LO` register.

> **Note:**
> Both compare and assignment are operating on each lane/component individually.<br>

Examples:
```c++
vec16 res, a, b;
// if true, stores 'a' into 'res', otherwise 'b'
res = a < b;
// constant values (0 or 2^x) are also allowed
res = a >= 32;

// full ternary:
vec32 x, y;
res = a != b; // (result can be ignored here)
res = select(x, y); // uses 'x' if a != b, otherwise 'y'
```

### Ternary
As a shorthand for the compare +`select()` builtin, you can use the ternary operator `?:`.<br>
Example:
```c++
vec16 res, a, b;
vec16 x, y;
res = a < b ? x : y;
```
This is equivalent to:
```c++
vec16 res, a, b;
vec16 x, y;
dummy = a < b;
res = select(x, y);
```

### Swizzle
Some operators can make use of swizzling, allowing for more complex operations.<br>
You can however only use swizzling on the right-hand side of an operation.<br>
This is a hardware limitation.<br>
For Example:
```c++
vec16 a, b, mask;
// masks the first 4 lanes of 'a' against only the first lane of 'mask', same for the last 4 lanes
a &= mask.xxxxXXXX;
a = b + b.x; // adds the first lane of 'b' to all lanes of 'b', storing the result in 'a'
```

## Annotations
Statements and functions can be marked with an annotation, which is a string starting with `@`, optionally with arguments.<br>
Currently the following annotations are supported:<br>

### `@Barrier(string)`
Prevents any reordering of instructions across each other if they share the same barrier name.<br>
Usually this is not needed, since RSPL will automatically handle logic needed for safe re-ordering.<br>
The only exception is memory access that has no visible dependency via registers.<br>
E.g. this code would be safe by default:
```c++
vec16 val;
val = load(SOME_ADDRESS);
vec16 res = val + 2;
store(res, SOME_ADDRESS);
```
Since it can trace that the write depends on the read.<br>
<br>
This code would be unsafe and needs a barrier as shown here:
```c++
vec16 val;
@Barrier("some-name") val = load(SOME_ADDRESS);
vec16 res = 2;
@Barrier("some-name") store(res, SOME_ADDRESS);
```
Since RSPL won't, and can't, safely know if the memory is the same or not.<br>
In that case adding a barrier will prevent the store from being moved before the load.<br>
<br>
A barrier can take an optional second argument setting its mode:

```c++
@Barrier("name")          // same as: @Barrier("name", strict)
@Barrier("name", before)
@Barrier("name", after)
```
- **`strict`** (the default): full mutual ordering — no two `strict` ops of the
  same name may cross each other. This is the original behavior.
- **`before`**: the op must stay *before* any `after`/`strict` op of the same
  name, but `before` ops stay freely reorderable among each other.
- **`after`**: the op waits for all `before`/`strict` ops of the same name,
  and none of them may sink below it. Multiple `after` ops are freely
  reorderable among each other (use `strict` if they must stay ordered).

The typical use is a group of independent memory writes followed by something
that consumes all of them at once (e.g. a DMA transfer): the stores don't care
about their order relative to each other, only that the DMA starts last.
Tagging the whole group `strict` would needlessly serialize the stores and
hurt dual-issue scheduling:
```c++
@Barrier("dma-out", before) store(a, BUF, 0x00);
@Barrier("dma-out", before) store(b, BUF, 0x08);
@Barrier("dma-out", before) store(c, BUF, 0x10);
// ...stores may still be interleaved freely with each other...
@Barrier("dma-out", after) set_dma_write(SIZE);
```

### `@Unlikely`
Marks the block of an `if`-statement (without `else`) as unlikely to execute.<br>
The block is moved out-of-line to the end of the current function, and the
condition is inverted so the common path falls through instead of branching
over the block.<br>
This avoids the taken-branch bubble on the hot path, the cold block jumps back
to the join point on its own.<br>
Example:
```c++
@Unlikely if(dmaBusy != 0)
{
  loop {
    dmaBusy = get_dma_busy();
  } while(dmaBusy != 0)
}
// hot path continues here without a taken branch
```

### `@Relative`
Marks a function as relative, meaning any caller will use a branch instead of a jump.<br>
This can be useful when wanting to implement position-independent code.<br>
Example:
```c++
@Relative 
function test() {
  ...
}
```

### `@Align(int)`
Adds explicit alignment to a function.<br>
This can be useful if it is expected to e.g. DMA code into a spot of a function.<br>
Example:
```c++
@Align(16)
function test() {
  ...
}
```

### `@NoReturn`
Omits any return instruction at the end of a function.<br>
Can be used in situations where the function should flow into the next one.<br>
Example:
```c++
@NoReturn
function test() {
  ...
}

function test2() {
  // test() will continue execution here
}
```

## Builtins
RSPL provides a set of builtin macros, usually mapping directly to instructions.<br>
Here is a list of all builtins:

### `dma_in(dmem, rdram, [size])` & `dma_in_async(...)`
Performs a DMA transfer from RDRAM to DMEM.<br>
The `size` parameter is optional if the first argument is a label from the state section.<br>
Using `dma_in` will wait for the transfer, while `dma_in_async` will return immediately.<br>

### `dma_out(dmem, rdram, [size])` & `dma_out_async(...)`
Performs a DMA transfer from DMEM to RDRAM.<br>
The `size` parameter is optional if the first argument is a label from the state section.<br>
Using `dma_out` will wait for the transfer, while `dma_out_async` will return immediately.<br>

### `dma_await()`
Waits for all DMA transfers to be finished.<br>
This uses libdragon's `DMAWaitIdle` function.

### `get_cmd_address([offset])`
Stores the DMEM address for the current command into a scalar variable.<br>
The optional offset can be used as a relative offset to that, without any extra cost.<br>
This is the equivalent of `CMD_ADDR` in libdragon, except that it returns the address itself.<br>

### `load_arg([offset])`
Loads an argument from the current command from DMEM, `offset` is in bytes.<br>
If you only need the address use `get_cmd_address()` instead.<br>
For loads prefer this function as it uses only 1 instruction.<br> 

### `swap(a, b)`
Swaps two scalar or vector values in place.
Examples:
```c++
u32 a, b; vec16 v0, v1;
swap(a, b); // swap two scalars
swap(v0, v1); // swap two vectors
```

### `abs(vec a)`
Absolute value of a 16-bit or 32-bit vector.<br>
Examples:
```c++
vec16 a;
a = abs(a);
```

### `min(vec a, vec b)` & `max(vec a, vec b)`
Min/Max value of a 16-bit vector.<br>
These functions are aliases for `a < b` and `a >= b`.<br>
Just like a compare, the comparison result can be used for further operations.<br>
To fetch it use `get_vcc()` or use `select()` for further selections.<br>

Examples:
```c++
vec16 a, b;
a = min(a, b);
```

### `abs(vec a)`
Absolute value of a 16-bit or 32-bit vector.<br>
Examples:
```c++
vec16 a;
a = abs(a);
```

### `clip(vec a, vec b)`
Calculates clipping codes for two 16-bit or 32-bit vectors.<br>
The result must be stored into a scalar variable.<br>
Each bit in the result represents an axis, '1' being outside, '0' being inside.<br>
From the LSB to MSB the order is:<br> 
Bit 0-8: `+x`, `+y`, `+z`, `+w`, `+X`, `+Y`, `+Z`, `+W`.<br>
Bit 9-15: `-x`, `-y`, `-z`, `-w`, `-X`, `-Y`, `-Z`, `-W`.<br>

Examples:
```c++
vec16 pos;
u32 clipCode = clip(pos, pos.w);
```

### `select(vec a, b)`
Selects between two vectors, based on the result of the last comparison.<br>
This can be used to implement a ternary operator.<br>
Note that this operates on each lane/component individually.<br>

Examples:
```c++
vec16 a, b;
vec32 res, dummy;

dummy = a < b; // compare, result doesn't matter here
res = select(a, b); // 'a' if last comparison was true, otherwise 'b'
res = select(a, 32); // constants are allowed too
```

### `get_acc()`
Returns accumulator value (MD/HI) as a 32-bit scalar.<br>

### `get_vcc()`
Stores the result of a vector comparison into a scalar variable.<br>
This should be used after a comparison or `min()`/`max()` call.<br>
The value will be a bitmask of `0` or `1`s for each vector component.

### `clear_vcc()`
Clears the VCC by doing a NOP vector operation.<br>

### `set_vcc(int value)`
Sets the VCC to a specific value.<br>
The argument must be a scalar variable or constant.

### MFC functions
Similar to the ones above, there are function to read/write to the MFC0 registers.<br>
- `get_dma_busy()`
- `get_rdp_start()` 
- `get_rdp_end()`
- `get_rdp_current()`
- `get_rdp_status()`
- `set_rdp_start(int value)`
- `set_rdp_end(int value)`
- `set_rdp_current(int value)`
- `set_rdp_status(int value)`
- `set_dma_addr_rsp(int value)`
- `set_dma_addr_rdram(int value)`
- `set_dma_write(int value)`
- `set_dma_read(int value)`

### `get_ticks()`
Returns the RCP clock (24bit) and stores it into a scalar variable.<br>
This can be used to measure performance of code in both emulators and on hardware.<br>

### `invert_half(vec a)` & `invert(vec a)`
Inverts a (single component of a) vector (`1 / x`).<br>
The `invert_half` version maps directly to the hardware instruction, returning `0.5 / x`.<br>
`invert` already multiplies the result by 2.

Example:
```c++
vec32 pos;
posInv.w = invert_half(pos).w;
```

### `invert_half_sqrt(vec a)`
Inverted square-root of a (single component of a) vector (`1 / sqrt(x)`).<br>

Example:
```c++
vec32 pos;
posSqrtInv.w = invert_half_sqrt(pos).w;
```

### `load(u32 address, offset, ...)`
Loads a value from memory `address` into a register.<br>
Examples:
```c++
u32 address;
u32 v = load(SOME_STATE_LABEL); // load 32-bit scalar
u8 v = load(SOME_STATE_LABEL); // load 8-bit scalar
vec16 a = load(address, 0x10); // loads entire 16-bit vector from address + 0x10
vec32 a = load(address); // loads a 32-bit vector
vec16 b = load(address, 0x10).xyzwxyzw; // loads the first four lanes, repeating them

vec32 c; // only load the first 4 lanes
c.xyzw = load(address, 0x00).xyzw;

// load entire vector, writing into the register starting from lane 5
c.Y = load(address, 0x00);
```
There is some special behaviour for`vec32`:<br>
The assumed memory-layout is that the fractional part follows the integer part after each register.<br>
Meaning it should look like this (two bytes per letter): `IIII IIII FFFF FFFF`.<br>
If you specify a partial or repeating load (e.g. `.xyzw`, `.xyzwxyzw`)  it should look like this: `IIII FFFF`.<br>

In general, the swizzle will specify the amount of components and the target offset.<br>
The fractional part always comes after that block.

### `load_unaligned(u32 address, offset, ...)`
Exactly the same as load in almost all cases with no overhead.<br>
If the load is a full vector, this will emit a 2 instruction version handling the misalignment.<br> 
Whenever possible, prefer using `load()` instead, and make sure data is aligned.<br>

### `store(value, address, offset)` 
Stores a value from a register into memory.<br>

Similar to `load()`, there is some special behaviour for vectors.<br>
Swizzling will work in the same way as for `load()`, also assuming the same memory layout.<br>
However it has to be set in the argument.<br>

Example:
```c++
u32 address, value;
vec16 uv;
store(value, address); // store 32-bit scalar
store(value, address, 0x10); // store 32-bit scalar at address + 0x10
store(uv, address); // stores entire vector to address
store(uv.xy, address, 0x0C); // stores the first two lanes to address + 0x0C
store(uv.XYZW, address, 0x0C); // stores the last 4 lanes to address + 0x0C
```

### `store_unaligned(value, address, offset)`
Exactly the same as store in almost all cases with no overhead.<br>
If the store uses a full vector, this will emit a 2 instruction version handling the misalignment.<br> 
Whenever possible, prefer using `store()` instead, and make sure the pointer is aligned.<br>

### `load_vec_u8(address, offset)` & `load_vec_s8(...)`
Special load for packed 8-bit vectors, using the `lpv` / `luv` instructions.<br>
Instead of loading 16-bit per lane, it loads 8-bit per lane expanding the value.<br>
This only accepts `vec16` variables, and an `ufract`/`sfract` type should be assumed.<br>
Example:
```c++
vec16 color = load_vec_u8(ptrColor, 0x08);
```

### `store_vec_u8(valuem, address, offset)` & `store_vec_s8(...)`
Special store for packed 8-bit vectors, using the `spv` / `suv` instructions.<br>
Instead of storing 16-bit per lane, it stores 8-bit per lane scaling the value.<br>
This only accepts `vec16` variables, and an `ufract`/`sfract` type should be assumed.<br>
Example:
```c++
vec16 color;
store_vec_u8(color, ptrColor, 0x08);
```

### `load_byte_lo/hi(address, [offset])` & `store_byte_lo/hi(value, address, [offset])`
Access a **single byte** of one lane, using the `lbv` / `sbv` instructions.<br>
The lane is taken from the swizzle, `_lo` / `_hi` picks which half of it:<br>

| form | half of the lane | value |
| --- | --- | --- |
| `_hi` | upper byte | value &times; 256 |
| `_lo` | lower byte | plain 0-255 |

Only that one byte is read or written, the other half of the lane keeps its
value. So a load only yields a clean `0-255` number if the lane was cleared
first &mdash; loading both halves separately builds a 16-bit lane out of two bytes.<br>
The offset is a byte offset and is **not** scaled, so it has to fit into `-64` to `63`.<br>
A single-lane swizzle (`.x` &hellip; `.W`) is required.<br>

Example:
```c++
vec16 v;
u32 ptr;
v.x = load_byte_lo(ptr, 0x10);  // lbv $v01, 1, 16, $t0  -> low byte of lane x
v.z = load_byte_hi(ptr);        // lbv $v01, 4,  0, $t0  -> high byte of lane z
store_byte_lo(v.x, ptr, 0x10);  // sbv $v01, 1, 16, $t0  -> writes (lane x & 0xFF)
```

### `load_transposed(row, address, [offset])`
Special load (`ltv`) that can be used to perform a 8x8 transpose of registers.<br>
This will load 16 bytes (8 16bit values) of linear memory into 8 different registers and lanes.<br>
The target register must be either $v00, $v08, $v16 or $v24.<br>
And it will touch all 8 registers (7 after the one you specified), with one lane of each.<br>
The lane of each register as it moves diagonally is determined by the row number.<br>
See https://emudev.org/2020/03/28/RSP.html#128-bit-vector-transpose for more details.

Example:
```c++
vec16<$v08> t0;
t0 = load_transposed(7, buff, 0x10);
t0 = load_transposed(6, buff, 0x20);
t0 = load_transposed(5, buff, 0x30);
```

### `store_transposed(vec, row, address, [offset])`
Special store (`stv`) that can be used to perform a 8x8 transpose of registers.<br>
This store load 16 bytes (8 16bit values) into linear memory from 8 different registers and lanes.<br>
The source register must be either $v00, $v08, $v16 or $v24.<br>
And it will go through 8 registers (7 after the one you specified), with one lane of each.<br>
The lane of each register as it moves diagonally is determined by the row number.<br>
See https://emudev.org/2020/03/28/RSP.html#128-bit-vector-transpose for more details.

Example:
```c++
vec16<$v08> v0;
store_transposed(v0, 6, buff);
store_transposed(v0, 5, buff, 0x10);
store_transposed(v0, 7, buff, 0x10);
```

### `vecDst = transpose(vecSrc, address, sizeX, sizeY)`
Transposes a set of registers (treating them as a matrix).
This requires temporary storage for the transposed data, which is where `address` points to.<br>
Make sure that buffer can hold 8 total registers worth of data.<br>
For matrices with a size of 4x4 or smaller a faster version is used.<br> 
Doing the transpose in-place (vecDst == vecSrc) is also faster.<br>

Be aware that while you are forced to specify the start of a group of 8 registers as the source/target,
the transpose will touch all 8 registers in the group.<br>

Example:
```c++
u16 buff = SOME_BUFFER;
vec16<$v08> vecSrc0, vecSrc1, vecSrc2, vecSrc3, vecSrc4, vecSrc5, vecSrc6, vecSrc7;
vec16<$v16> vecDst0, vecDst1, vecDst2, vecDst3, vecDst4, vecDst5, vecDst6, vecDst7;

vecDst0 = transpose(vecSrc0, buff, 8, 8);
```

### `assert(code)`
Asserts with a given code (0 - 0xFFFF).<br/>
For conditional checks, wrap this in a branch (which has special optimizations to keep it short). 

Example:
```c++
u32 someBuff;
if(someBuff == 0)assert(0x42);
```


### `asm(x)`
Injects raw asm/text into the output, no checks are performed<br>
Note that this acts as a barrier for optimizations / reordering.<br>
Example:
```c++
asm("sll $a1, $s5, 5"); 
```

### `asm_op(opcode, args...)`
Single raw asm instruction, with the opcode and arguments separated.<br>
In contrast to `asm()`, this will allow for reordering.<br>
However using an instruction or argument that is unknown to RSPL may result in an error.<br>

### `asm_include(filePath)`
Includes a raw ASM file directly at the position of the call.<br>
This will also act as a barrier for optimizations / reordering.<br>
Example:
```c++
asm_include("./some_ucode.inc");
```

## Magma
RSPL supports writing magma vertex shaders.
To enable magma mode, pass `--magma` on the command line.<br>
When this mode is enabled, different syntax becomes available and the file must be structured slightly differently.

### `shader`
This is a special function that must be defined exactly once in your file.<br>
In a magma vertex shader, there are no commands, but instead a single entry point.
This is the code that will be run whenever the shader is invoked.<br>
Example:
```c++
shader myshader()
{
  // ...
}
```

### `uniform`
Uniforms are a type of state which can be used to provide constant values as input to the shader.<br>
Multiple uniforms can be defined, and each of them is assigned a binding number.<br>
Example:
```c++
uniform<0> MATRICES
{
  vec16 MATRICES_MVP[4];
  vec16 MATRICES_MV[4];
}
```

### `attribute`
This keyword is used to define the layout of input vertices.<br>
Multiple attributes can be defined, and each of them is assigned an input number.<br>
Attributes can be marked as optional.<br>
Example:
```c++
attribute<0> s16 POSITION[3];
attribute<1> u32 COLOR?; // use '?' to mark the attribute as optional
```

### `@AttrLoader(string)`
This annotation is used to mark an instruction as an attribute loader.<br>
Attribute loaders must be either scalar or vector load instructions, which is the case for any of the builtin `load()` functions.<br>
Magma will then automatically patch the offset of these instructions to the configured offset of the specified attribute.<br>
Therefore, the address register should point to the beginnning of a vertex, so that they load the value of the attribute.<br>
Pass the name of an attribute as the argument of the annotation.<br>
Example:
```c++
// No need to specify the offset, it will be automatically patched
@AttrLoader("POSITION") position.xyzw = load(vertex_ptr).xyzw;
```

### `@AttrPatch(string)`
This annotation is used to mark an instruction as an attribute patch.<br>
The string argument is the name of an attribute, plus an assembly instruction separated by a colon.<br>
When the patch is applied, the marked instruction is replaced by that assembly instruction.<br>
When an optional attribute is omitted, all patches of that attribute are applied.<br>
Example:
```c++
// When the COLOR attribute is omitted, this instruction gets replaced with vnop
@AttrPatch("COLOR:vnop") vrgba:sfract *= vrgba_in:sfract;
```

### Further restrictions
When magma mode is enabled, no commands may be defined.<br>
Also, any `state`, `data` or `bss` blocks may only contain `extern` labels.

## References
- <a href="https://emudev.org/2020/03/28/RSP.html" target="_blank">RSP Instruction Set</a>
