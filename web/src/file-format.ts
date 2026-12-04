import {isWordFile} from './word-content';
export function fileKind(path:string) {
  if(isWordFile(path))return 'word';
  if(/\.(pdf|pptx|pptm|ppsx|avif|jp2|png|jpe?g|bmp|gif|tiff?|webp|heic|heif)$/i.test(path))return 'media';
  if(/\.(h5ad|h5|hdf5|h5seurat|loom|rds|rda|rdata|parquet|bam|cram|bcf)$/i.test(path) || /\.(mtx|fasta|fna|faa|fa|fq|fastq|sam|vcf)(\.(gz|bgz|bgzf))?$/i.test(path))return 'bio';
  if(/\.(zip|tar|tgz|gz|xz|bz2|bgz)$/i.test(path))return 'archive';
  return 'common';
}

export function formatLabel(name:string):string | undefined {
  const ext=name.split('.').at(-1)?.toLowerCase();
  if(isWordFile(name))return 'Word 文档';
  if(!ext || !name.includes('.'))return;
  if(['txt','md','log','json','jsonl','ndjson','xml','yaml','yml','html','r','py','rmd','qmd','js','ts','sh'].includes(ext))return ext.toUpperCase()+' 文本';
  if(['pdf','pptx','pptm','parquet','rda','rds','rdata','loom'].includes(ext))return ext.toUpperCase()+' 文件';
  if(['xlsx','xls','xlsm','xlsb','ods'].includes(ext))return '电子表格';
}
