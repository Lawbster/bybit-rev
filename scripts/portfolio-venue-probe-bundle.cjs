// Build a self-contained two-file public probe; ws is its sole external dependency.
const ts=require('typescript'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),zip=require('node:child_process');
const root='backtests/portfolio-venue-feasibility/vc02',dir=path.resolve(root,'public-probe-v2'),hash=p=>crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
fs.mkdirSync(dir,{recursive:false});
const probe='scripts/portfolio-venue-public-probe.cjs',src='scripts/data-arena/feeds.ts',source=fs.readFileSync(src,'utf8'),js=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText;
fs.copyFileSync(probe,path.join(dir,'probe.cjs'),fs.constants.COPYFILE_EXCL);fs.writeFileSync(path.join(dir,'feeds.js'),js,{flag:'wx'});
fs.writeFileSync(path.join(dir,'manifest.json'),JSON.stringify({protocol:'VC02 PUBLIC READ-ONLY',source:{probe:hash(probe),feeds:hash(src)},files:Object.fromEntries(['probe.cjs','feeds.js'].map(f=>[f,hash(path.join(dir,f))]))},null,2),{flag:'wx'});
const output=path.resolve(root,'public-probe-v2.zip');if(fs.existsSync(output))throw Error('existing bundle');zip.execFileSync('tar',['-a','-cf',output,'-C',dir,'probe.cjs','feeds.js','manifest.json']);
console.log(JSON.stringify({zip:output,sha256:hash(output)}));
