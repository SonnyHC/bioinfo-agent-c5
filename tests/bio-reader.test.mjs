import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { readBio } from '../desktop/bio-reader.cjs';

// Independent writers: anndata.write_h5ad (CSR and categorical obs), h5py,
// SeuratObject::CreateSeuratObject / saveRDS and pysam (BAM / BCF).
const fixtures = fileURLToPath(new URL('./fixtures/bio/', import.meta.url));
const read = (name, q = {}) => readBio(path.join(fixtures, name), q);
async function temporary(t) {
  const folder = await mkdtemp(path.join(tmpdir(),'bib-bio-test-'));
  t.after(() => rm(folder,{recursive:true,force:true}));
  return folder;
}

test('reads sparse AnnData dimensions, categories, expression and coordinates from the actual h5ad', async () => {
  const info = await read('cells.h5ad');
  assert.match(info.text,/3 个细胞 × 2 个特征/);
  assert.match(info.text,/obsm：spatial/);
  assert.match((await read('cells.h5ad',{column:'sample'})).text,/A\t2\nB\t1/);
  const data = await read('cells.h5ad',{query:'Actb',offset:1,limit:1});
  assert.match(data.text,/C2\t3/); assert.equal(data.nextOffset,2);
  assert.match(data.location,/\/X/);
  assert.match((await read('cells.h5ad',{sheet:'/obsm/spatial',action:'read',offset:2})).text,/\[1 2\]/);
});

test('reads a 10x sparse HDF5 matrix by feature id', async () => {
  const answer = await read('matrix.h5',{query:'ENS2'});
  assert.match(answer.text,/C1\t0\nC2\t3\nC3\t4/);
});

test('reads a genuine Seurat v5 RDS with split metadata and sparse layer', async () => {
  assert.match((await read('seurat.rds')).text,/layer counts，维度 2 个特征 × 3 个细胞/);
  assert.match((await read('seurat.rds',{column:'sample'})).text,/A\t2\nB\t1/);
  assert.match((await read('seurat.rds',{query:'Actb',sheet:'counts',offset:2})).text,/C3\t4/);
});

test('retrieves genuine indexed BAM and unindexed BCF records overlapping a region', async () => {
  const bam=await read('reads.bam',{region:'chr1:103-110'});
  assert.match(bam.text,/read1\t0\tchr1\t100/);
  assert.doesNotMatch(bam.text,/read0|read2/);
  const variant=await read('vars.bcf',{region:'chr1:100-100'});
  assert.match(variant.text,/chr1\t100\tv100\tC\tT/);
  assert.doesNotMatch(variant.text,/v301/);
});

test('reads a compressed Visium MEX matrix and links barcodes and coordinates from sibling folders', async t => {
  const root=await temporary(t), dir=path.join(root,'filtered_feature_bc_matrix');
  await mkdir(dir); await mkdir(path.join(root,'spatial'));
  await Promise.all([
    writeFile(path.join(dir,'matrix.mtx.gz'),gzipSync('%%MatrixMarket matrix coordinate integer general\n% synthetic\n2 3 3\n1 1 9\n2 2 7\n2 3 4\n')),
    writeFile(path.join(dir,'features.tsv.gz'),gzipSync('id1\tFoxp1\n'+'id2\tActb\n')),
    writeFile(path.join(dir,'barcodes.tsv.gz'),gzipSync('C1\nC2\nC3\n')),
    writeFile(path.join(root,'spatial','tissue_positions.csv'),'barcode,in_tissue\nC1,1\n'),
  ]);
  const file=path.join(dir,'matrix.mtx.gz');
  const info=await readBio(file); assert.match(info.text,/2 个特征，3 个条形码/);
  assert.match(info.text,/spatial\/tissue_positions.csv/);
  const answer=await readBio(file,{query:'Actb',limit:1});
  assert.match(answer.text,/2\t2\tC2\t7/); assert.equal(answer.nextOffset,1);
  assert.match((await readBio(file,{query:'id2',offset:1})).text,/2\t3\tC3\t4/);
});

test('recognises multiline FASTQ, long FASTA, SAM reference spans, and VCF interval END', async t => {
  const dir=await temporary(t);
  const cases=[
    ['example.fastq.gz',gzipSync('@r1\nACG\nTGA\n+\nIII\nIII\n'),{query:'r1'},/r1\t6\tACGTGA/],
    ['example.fa','>record\n'+'T'.repeat(70023)+'\n',{},/record\t70023\tT{160}/],
    ['example.sam','@HD\tVN:1.6\n@SQ\tSN:chr2\tLN:50\nR\t0\tchr2\t8\t60\t3M3N2M\t*\t0\t0\tACGTT\tIIIII\n',{region:'chr2:15-15'},/R\t0\tchr2\t8/],
    ['example.vcf','##fileformat=VCFv4.3\n#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\nchr2\t8\tDEL42\tT\t<DEL>\t.\tPASS\tEND=19\n',{region:'chr2:15-16'},/DEL42/],
  ];
  for(const [name,content,query,expected] of cases) {
    const p=path.join(dir,name); await writeFile(p,content);
    assert.match((await readBio(p,query)).text,expected);
  }
  await assert.rejects(readBio(path.join(dir,'example.sam'),{region:'chr2:30-2'}),/起止坐标无效/);
  await assert.rejects(readBio(path.join(dir,'example.fa'),{},AbortSignal.abort()),{name:'AbortError'});
});

test('finds physical rows inside Visium HD Parquet and preserves the source row number across row groups', async () => {
  assert.match((await read('tissue_positions.parquet')).text,/3 行，4 列/);
  const sliced = await read('tissue_positions.parquet',{action:'read',column:'pxl_col_in_fullres',offset:2});
  assert.match(sliced.text,/3\t39/); assert.equal(sliced.nextOffset,null);
  const found=await read('tissue_positions.parquet',{action:'search',query:'C2'});
  assert.match(found.text,/2\tC2\t1\t17\t33/);
  assert.match((await read('samples.rda',{action:'read',sheet:'a'})).text,/T8\t53/);
});

test('AnnData without X uses the actual layer and the separate raw feature axis', async () => {
  const info=await read('layers.h5ad');
  assert.match(info.text,/表达矩阵：layers\/counts, raw\/X/);
  assert.match((await read('layers.h5ad',{query:'Actb'})).text,/Actb（layers\/counts 原值）/);
  const raw=await read('layers.h5ad',{query:'RawActb',sheet:'/raw/X'});
  assert.match(raw.text,/RawActb（raw\/X 原值）/);
  assert.match(raw.text,/C3\t4/);
  assert.match((await read('layers.h5ad',{query:'Actb',sheet:'/layers/counts'})).text,/C2\t3/);
});

test('maps v3 dimnames and Seurat v5 split layer masks to the correct cells', async () => {
  assert.match((await read('seurat-v3.rds',{query:'Actb'})).text,/C2\t3\.0/);
  const split=await read('seurat-split.rds',{query:'Actb',sheet:'counts.B'});
  assert.match(split.text,/C3\t4\.0\nC4\t19\.0/);
  assert.doesNotMatch(split.text,/C1\t/);
  const wholeChrom=await read('vars.bcf',{region:'chr1'});
  for(const locus of ['v8','v100','v301']) assert(wholeChrom.text.includes(locus));
});

test('queries Loom gene aliases and alternate layers; valid unnamed axes retain real dimensions', async () => {
  assert.match((await read('semantic.loom')).text,/2 个特征 × 3 个细胞/);
  assert.match((await read('semantic.loom',{column:'Sample'})).text,/A\t2\nB\t1/);
  assert.match((await read('semantic.loom',{query:'Actb'})).text,/C2\t3\nC3\t4/);
  assert.match((await read('semantic.loom',{query:'G22',sheet:'/layers/alternate'})).text,/C2\t33\nC3\t44/);
  const unnamed=await read('unnamed.loom',{query:'Actb'});assert.match(unnamed.text,/2 个特征 × 2 个细胞/);assert.match(unnamed.text,/没有保存/);
});

test('queries SeuratDisk HDF5 sparse counts, dense expression in column-major layout, and R factors', async () => {
  assert.match((await read('semantic.h5seurat')).text,/2 个特征 × 3 个细胞/);
  assert.match((await read('semantic.h5seurat',{column:'sample'})).text,/A\t2\nB\t1/);
  assert.match((await read('semantic.h5seurat',{query:'Actb'})).text,/C2\t3\nC3\t4/);
  assert.match((await read('semantic.h5seurat',{query:'Actb',sheet:'/assays/RNA/data'})).text,/C2\t3.25\nC3\t4.5/);
});
