"""Fixed, local, read-only genomic data operations used by the Electron main process."""
import csv
import gzip
import itertools
import json
import os
import re
import sys
from pathlib import Path

# Isolated mode omits even the trusted script directory.
sys.path.insert(0, str(Path(__file__).resolve().parent))


def number(q, name, default, minimum):
    value = q.get(name, default)
    if isinstance(value, bool) or not isinstance(value, int) or value < minimum:
        raise ValueError(f'{name} 需要大于等于 {minimum} 的整数。')
    return value


def linefile(p):
    return (gzip.open if p.suffix.lower() in ('.gz', '.bgz', '.bgzf') else open)(
        p, 'rt', encoding='utf-8-sig', newline='')


def emit(text, location, next_offset=None, **extra):
    return dict(text=text, location=location, nextOffset=next_offset, **extra)


def page(items, q):
    """Offset counts matching records, not bytes or file lines."""
    rows = list(itertools.islice(items, q['offset'], q['offset'] + q['limit'] + 1))
    more = q['offset'] + q['limit'] if len(rows) > q['limit'] else None
    return rows[:q['limit']], more


def result(records, q, p, heading, source='记录'):
    values, cursor = page(records, q)
    body = '\n'.join(str(v) for v in values) or '没有匹配的记录。'
    return emit(heading + '\n' + body, f'{p.name} · {source}（结果起点 {q["offset"]}）', cursor)


def near(directory, names):
    for name in names:
        p = directory / name
        if p.is_file() and not p.is_symlink():
            return p
    return None


def spatial_positions(p):
    for folder in (p.parent/'spatial', p.parent.parent/'spatial'):
        if not folder.is_symlink():
            hits = near(folder, ('tissue_positions.csv', 'tissue_positions_list.csv', 'tissue_positions.parquet'))
            if hits:
                return hits
    return None


def matrix(p, q):
    with linefile(p) as f:
        banner = f.readline().lower().split()
        if len(banner) != 5 or banner[:3] != ['%%matrixmarket', 'matrix', 'coordinate']:
            raise ValueError('这里支持 Matrix Market coordinate 坐标矩阵。')
        dims = next((s for s in f if s.strip() and not s.startswith('%')), '')
        nr, nc, nnz = map(int, dims.split())
        genes = near(p.parent, [name + tail for name in ('features.tsv','genes.tsv') for tail in ('','.gz')])
        barcodes = near(p.parent, ['barcodes.tsv', 'barcodes.tsv.gz'])
        positions = spatial_positions(p)
        details = (f'10x MEX：{nr} 个特征，{nc} 个条形码，矩阵记录 {nnz}。' if genes and barcodes else
                   f'Matrix Market 坐标矩阵：{nr} 行，{nc} 列，矩阵记录 {nnz}。')
        if genes: details += f'\n特征表 {genes.name}'
        if barcodes: details += f'\n条形码表 {barcodes.name}'
        if positions: details += f'\n空间坐标 spatial/{positions.name}'
        if q['action'] == 'inspect' and not q['query']:
            return emit(details, p.name + ' · Matrix Market 维度行')
        wanted = None
        if q['query']:
            if not genes:
                if not q['query'].isdecimal(): raise ValueError('缺少 features.tsv；可传入矩阵内的一基行号。')
                wanted = {int(q['query'])}
            else:
                with linefile(genes) as stream:
                    wanted = {i for i, row in enumerate(csv.reader(stream, delimiter='\t'),1)
                              if q['query'].casefold() in [v.casefold() for v in row[:2]]}
                if not wanted: return emit(details + '\n特征表中没有该标识。', genes.name)
        rows, cursor = page((s.split() for s in f if s.strip() and not s.startswith('%')
                             and (wanted is None or int(s.split(None,1)[0]) in wanted)), q)
        indexes = {int(row[1]) for row in rows}
        names = {}
        if barcodes and indexes:
            with linefile(barcodes) as stream:
                for n, name in enumerate(stream, 1):
                    if n in indexes: names[n] = name.rstrip()
                    if n >= max(indexes): break
        lines = ['\t'.join([row[0],row[1],names.get(int(row[1]),''),row[2] if len(row)>2 else '1']) for row in rows]
        return emit(details + '\n行号\t列号\t条形码\t坐标值\n' + ('\n'.join(lines) or '没有匹配的记录。'), p.name+' · 坐标记录（一基）', cursor)


def records(f, fastq):
    """Keep a short sequence preview even for a chromosome stored on one unbroken line."""
    def segments():
        start = True
        while piece := f.readline(65536):
            end = piece.endswith(('\r','\n'))
            yield start, piece.rstrip('\r\n')
            start = end
    state, name, preview, length, qual = 'header', None, '', 0, 0
    for start, seq in segments():
        if start and ((not fastq and seq.startswith('>')) or (fastq and state == 'header' and seq.startswith('@'))):
            if not fastq and name is not None: yield (name, length, preview)
            state, name, preview, length, qual = 'sequence', seq[1:][:600], '', 0, 0
        elif start and fastq and state == 'sequence' and seq.startswith('+'):
            state = 'quality'
        elif state == 'sequence':
            preview += seq[:max(0, 160-len(preview))]
            length += len(seq)
        elif state == 'quality':
            qual += len(seq)
            if qual > length: raise ValueError('FASTQ 质量分数与序列长度不相等。')
            if qual == length:
                yield name, length, preview
                name, state = None, 'header'
        elif seq.strip():
            raise ValueError('序列文件的记录起始标志有误。')
    if fastq and name is not None: raise ValueError('FASTQ 最后一个记录不完整。')
    if not fastq and name is not None: yield name, length, preview


def sequences(p, q, fastq):
    with linefile(p) as f:
        values = (f'{name}\t{n}\t{sequence}' for name,n,sequence in records(f, fastq)
                  if q['query'].casefold() in name.casefold())
        return result(values,q,p,('FASTQ' if fastq else 'FASTA')+' · 名称\t序列长度\t前 160 个碱基或残基')


def region(q):
    if not q.get('region'): return None
    match = re.fullmatch(r'([^\s:]+)(?::([\d,]+)-([\d,]+))?',q['region'])
    if not match: raise ValueError('区间格式应为 chr1 或 chr1:100-200（一基，含两端）。')
    chrom,lo,hi = match.groups()
    start, end = (int(lo.replace(',','')),int(hi.replace(',',''))) if lo else (1, 2**63-1)
    if start < 1 or end < start: raise ValueError('区间起止坐标无效。')
    return chrom,start,end


def genomic(p, q, ext):
    r = region(q)
    is_variant = ext in ('vcf','bcf')
    if ext in ('vcf','sam') and not (ext == 'vcf' and r and any(Path(str(p)+s).is_file() for s in ('.tbi','.csi'))):
        with linefile(p) as f:
            lines = iter(f)
            prefix = '#' if is_variant else '@'
            headers = []
            for first in lines:
                if not first.startswith(prefix): break
                if len(headers) < 12 or first.startswith('#CHROM'): headers.append(first.strip()[:1200])
            else: first = ''
            if q['action']=='inspect' and not q['query'] and not r:
                return emit(ext.upper()+' 文件头\n'+'\n'.join(headers),p.name+' · header')
            def matches():
                for line in itertools.chain([first],lines):
                    if not line.strip(): continue
                    fields=line.rstrip().split('\t')
                    if r:
                        if is_variant:
                            chrom,pos=fields[0],int(fields[1])
                            end=pos+len(fields[3])-1
                            explicit=re.search(r'(?:^|;)END=(\d+)(?:;|$)',fields[7])
                            if explicit: end=max(end,int(explicit.group(1)))
                        else:
                            chrom,pos=fields[2],int(fields[3])
                            end=pos+max(1,sum(int(n) for n,op in re.findall(r'(\d+)([MIDNSHP=X])',fields[5]) if op in 'MDN=X'))-1
                        if chrom!=r[0] or end<r[1] or pos>r[2]: continue
                    if q['query'].casefold() in line.casefold(): yield line.rstrip()[:2500]
            return result(matches(),q,p,ext.upper()+' · '+(q.get('region') or '原始记录'))
    import pysam
    mode = 'rb' if ext=='bam' else 'rc' if ext=='cram' else 'r'
    with (pysam.VariantFile(str(p)) if is_variant else pysam.AlignmentFile(str(p), mode)) as data:
        if q['action']=='inspect' and not r and not q['query']:
            if is_variant:
                header = '样本：' + ', '.join(itertools.islice(data.header.samples,60)) + '\n参考序列：'+ ', '.join(itertools.islice(data.header.contigs,100))
            else: header = '参考序列及长度：' + ', '.join(f'{n}={s}' for n,s in itertools.islice(zip(data.references,data.lengths),100))
            return emit(ext.upper()+' 文件头\n'+header,p.name+' · header')
        if ext == 'cram': raise ValueError('CRAM 已读取文件头；读取比对记录需在本机脚本中指定匹配的参考 FASTA。')
        it = None
        if r:
            # If an imported index is missing, fall back to an actual sequential overlap query.
            if r[0] not in (data.header.contigs if is_variant else data.references):
                return emit('该参考序列不在文件头。', p.name+' · header')
            try: it = data.fetch(r[0],r[1]-1,min(r[2],2**31-1))
            except (ValueError,OSError): pass
        if it is None: it = iter(data) if is_variant else data.fetch(until_eof=True)
        def hits():
            for row in it:
                if r:
                    chrom = row.contig if is_variant else row.reference_name
                    if chrom != r[0]: continue
                    start = row.start if is_variant else row.reference_start
                    end = row.stop if is_variant else row.reference_end
                    if (end or start+1)<r[1] or start>=r[2]: continue
                line = str(row).rstrip() if is_variant else row.to_string()
                if q['query'].casefold() in line.casefold(): yield line[:2500]
        return result(hits(),q,p,ext.upper()+' · '+(q.get('region') or '原始记录'))


def parquet(p, q):
    import pyarrow.parquet as pq
    with pq.ParquetFile(p) as data:
        meta = data.metadata
        all_cols = data.schema_arrow.names
        if q.get('column') and q['column'] not in all_cols:
            raise ValueError('Parquet 中没有指定的列。')
        cols = [q['column']] if q.get('column') else all_cols[:15]
        info = f'Parquet：{meta.num_rows} 行，{len(all_cols)} 列。字段：' + ', '.join(all_cols[:100])
        if q['action'] == 'inspect' and not q['query'] and not q.get('column'):
            return emit(info, p.name + ' · schema')

        def records():
            completed = 0
            for group in range(meta.num_row_groups):
                count = meta.row_group(group).num_rows
                if not q['query'] and completed + count <= q['offset']:
                    completed += count
                    continue
                for batch in data.iter_batches(batch_size=512, row_groups=[group], columns=cols):
                    for row in batch.to_pylist():
                        completed += 1
                        if not q['query'] and completed <= q['offset']:
                            continue
                        cells = [str(row[c]) for c in cols]
                        if not q['query'] or any(q['query'].casefold() in c.casefold() for c in cells):
                            yield str(completed) + '\t' + '\t'.join(c[:900] for c in cells)
        rows = records()
        if q['query']:
            rows = itertools.islice(rows, q['offset'], None)
        hits = list(itertools.islice(rows, q['limit'] + 1))
        text = '\n'.join(hits[:q['limit']]) or '没有匹配的记录。'
        return emit(info + '\n行号\t' + '\t'.join(cols) + '\n' + text,
                    p.name+' · Parquet 行号（一基）',
                    q['offset'] + q['limit'] if len(hits) > q['limit'] else None)


def main():
    p = Path(sys.argv[1])
    q = json.loads(sys.argv[2])
    q.update(offset=number(q,'offset',0,0),limit=min(number(q,'limit',15,1),100),
             query=str(q.get('query') or ''),action=q.get('action','inspect'))
    ext = re.sub(r'\.(?:gz|bgz|bgzf)$','',p.name.lower()).rsplit('.',1)[-1]
    if ext == 'mtx': return matrix(p,q)
    if ext in ('fa','fasta','fna','faa','fastq','fq'): return sequences(p,q,ext in ('fastq','fq'))
    if ext in ('vcf','bcf','bam','sam','cram'): return genomic(p,q,ext)
    if ext in ('h5ad','h5','hdf5','h5seurat','loom'):
        from bio_hdf import read_hdf
        return read_hdf(p,q)
    if ext == 'parquet':
        return parquet(p,q)
    if ext in ('rds','rda','rdata'):
        from bio_rds import read_rds
        return read_rds(p,q)
    raise ValueError('此生信格式尚未接入专用读取器。')


if __name__ == '__main__':
    try: output = main()
    except ImportError as ex:
        output = {'dependency':ex.name or str(ex),'error':'Python 环境缺少所需的生信读取库。'}
    except (OSError,ValueError,TypeError,KeyError,IndexError,EOFError,RuntimeError,NotImplementedError) as ex:
        # Report the library error without leaking the local cache directory.
        output = {'error':'读取生信文件失败：'+str(ex).replace(sys.argv[1],Path(sys.argv[1]).name)[:450]}
    print(json.dumps(output, ensure_ascii=True, allow_nan=False))
