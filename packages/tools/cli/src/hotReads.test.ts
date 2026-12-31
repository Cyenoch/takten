import { expect, test } from "bun:test";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadProject } from "@takten/tools-host";
import { gameSourceProblems } from "./gameSource";

test("typed hot reads follow imported helpers, preserve inspection snapshots and ignore unrelated get calls", async () => {
  const root = await mkdtemp(join(tmpdir(), "takten-hot-reads-"));
  try {
    const config = join(root, "tsconfig.json");
    await mkdir(join(root, "src/client"), { recursive: true });
    await mkdir(join(root, "src/shared"));
    const ecs = resolve(import.meta.dir, "../../../ecs/src/index").replaceAll("\\", "/");
    const core = resolve(import.meta.dir, "../../../core/src/index").replaceAll("\\", "/");
    await writeFile(
      config,
      JSON.stringify({
        compilerOptions: { target: "es2022", module: "preserve", strict: true },
        include: ["src"],
      }),
    );
    const helper = join(root, "src/shared/helper.ts");
    const main = join(root, "src/client/main.ts");
    const helpers =
      'import {defineComponent,u32,type World,type EntityId} from "' +
      ecs +
      '";\nexport const Hp=defineComponent("Hp",{cur:u32()});\nexport function health(w:World,id:EntityId){return w.get(id,Hp).cur}';
    const program =
      'import {createApp} from "' +
      core +
      '";\nimport {health as readHp,Hp} from "../shared/helper";\n' +
      'createApp().component(Hp).system("update","move",({world})=>()=>{world.read(world.spawn(),Hp,()=>readHp(world,world.spawn()))}).presentationFrame("draw",({world})=>()=>{world.read(world.spawn(),Hp,()=>{world.get(world.spawn(),Hp).cur;new Map().get(0)})});\n' +
      'export function inspect(world:import("' +
      ecs +
      '").World){ const snapshot=world.get(world.spawn(),Hp); world.read(world.spawn(),Hp,()=>world.get(world.spawn(),Hp)); return ()=>snapshot.cur }\n' +
      'export function loop(world:import("' +
      ecs +
      '").World){ for(let i=0;i<4;i++){world.get(world.spawn(),Hp).cur;new Map().get(i);} }';
    await writeFile(helper, helpers);
    await writeFile(main, program);
    await writeFile(
      join(root, "takten.json"),
      JSON.stringify({ name: "hot", entry: "src/client/main.ts" }),
    );
    const game = await loadProject(root);
    const problems = await gameSourceProblems(game, config);
    expect(problems.map((p) => [p.file?.replaceAll("\\", "/"), p.line]).sort()).toEqual([
      ["src/client/main.ts", 3],
      ["src/client/main.ts", 5],
      ["src/shared/helper.ts", 3],
    ]);
    expect(problems.every((p) => p.column && p.fix?.includes("getField"))).toBeTrue();
    await writeFile(helper, helpers.replace("w.get(id,Hp).cur", 'w.getField(id,Hp,"cur")'));
    await writeFile(
      main,
      program.replaceAll(
        "world.get(world.spawn(),Hp).cur",
        'world.getField(world.spawn(),Hp,"cur")',
      ),
    );
    expect(await gameSourceProblems(game, config)).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
