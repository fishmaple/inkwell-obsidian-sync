import { build } from "esbuild";
await build({entryPoints:["cli/inkwell.ts"], platform:"node",target:"node22",bundle:true,format:"esm",
  banner:{js:"#!/usr/bin/env node"},outfile:"dist/inkwell.mjs"});
