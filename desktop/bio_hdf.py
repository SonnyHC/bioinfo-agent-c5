"""Backed HDF5 queries. Sparse datasets stay on disk, including AnnData X."""
from collections import Counter
from itertools import islice
import h5py
import numpy as np


def value(x):
    if isinstance(x,(bytes,np.bytes_)): return bytes(x).decode('utf-8',errors='replace')
    return str(x)


def child(g, key):
    # Only files imported into this dataset belong to this query.
    if not isinstance(g.get(key,getlink=True),h5py.HardLink):
        raise ValueError(f'{key} 不是本文件内的数据成员。')
    obj = g[key]
    if isinstance(obj,h5py.Dataset) and (obj.is_virtual or obj.external):
        raise ValueError(f'{key} 的数据保存在外部文件中。')
    return obj


def lookup(g, name):
    for part in str(name).strip('/').split('/'):
        if not part: continue
        if part in ('.','..') or not isinstance(g,h5py.Group): raise ValueError('HDF5 成员路径无效。')
        g=child(g,part)
    return g


def index_of(a, term):
    found = None
    for start in range(0,len(a),4096):
        for i, label in enumerate(a[start:start+4096],start):
            if value(label).casefold()==term.casefold():
                if found is not None:
                    raise ValueError('多个特征使用此名称，请使用唯一的特征 ID。')
                found = i
    return found


def yielded(text, where, next_offset=None):
    return {'text':text,'location':where,'nextOffset':next_offset}


def frame_index(frame):
    key=value(frame.attrs.get('_index','_index'))
    return child(frame,key)


def frame_values(dataset,start,end):
    if isinstance(dataset,h5py.Dataset):
        return [value(s) for s in dataset[start:end]]
    if 'codes' in dataset and 'categories' in dataset:
        codes=child(dataset,'codes')[start:end]
        cats=child(dataset,'categories')
        return [value(cats[int(code)]) if code>=0 else '(缺失)' for code in codes]
    if 'values' in dataset and 'mask' in dataset:
        vals=child(dataset,'values')[start:end]
        mask=child(dataset,'mask')[start:end]
        return ['(缺失)' if missing else value(v) for missing,v in zip(mask,vals)]
    if 'values' in dataset and 'levels' in dataset:
        codes=child(dataset,'values')[start:end]
        cats=child(dataset,'levels')
        return [value(cats[int(code)-1]) if 1 <= code <= len(cats) else '(缺失)' for code in codes]
    raise ValueError('此 obs 列的编码尚未支持。')


def grouped(frame,column,n,q,where):
    structured = isinstance(frame,h5py.Dataset)
    available = (frame.dtype.names or ()) if structured else frame.keys()
    if column not in available: raise ValueError('元数据中没有字段 '+column+'。')
    data=frame.fields(column) if structured else child(frame,column)
    counts=Counter()
    if structured:
        for start in range(0,n,4096): counts.update(value(v) for v in data[start:start+4096])
    elif isinstance(data,h5py.Group) and (('codes' in data and 'categories' in data) or ('values' in data and 'levels' in data)):
        first = 0 if 'codes' in data else 1
        codes=child(data,'codes' if first == 0 else 'values')
        cats=child(data,'categories' if first == 0 else 'levels')
        frequencies=Counter()
        for start in range(0,n,65536):
            keys,values=np.unique(codes[start:start+65536],return_counts=True)
            for key,num in zip(keys,values): frequencies[int(key)] += int(num)
        for key,num in frequencies.items(): counts[value(cats[key-first]) if first<=key<len(cats)+first else '(缺失)'] += num
    else:
        for start in range(0,n,4096): counts.update(frame_values(data,start,min(n,start+4096)))
    groups=counts.most_common()
    start=q['offset']; end=min(start+q['limit'],len(groups))
    body='\n'.join(f'{key}\t{num}' for key,num in groups[start:end])
    return yielded(f'{n} 个细胞，按 {column} 分为 {len(groups)} 组。\n分组\t细胞数\n'+body,where+' · '+column,end if end<len(groups) else None)


def sparse_get(x,outer,inner):
    ptr=child(x,'indptr')
    indexes,data=child(x,'indices'),child(x,'data')
    lo,hi=map(int,ptr[outer:outer+2])
    amount=0
    # Sparse inputs may contain unsorted or duplicate indices.
    for start in range(lo,hi,32768):
        idx=indexes[start:min(start+32768,hi)]
        positions=np.flatnonzero(idx==inner)
        for i in positions: amount+=data[start+int(i)].item()
    return amount


def expression(x,layout,gene,start,end):
    if layout=='dense': return x[start:end,gene]
    if layout=='csc-column':
        ptr=child(x,'indptr')
        indices,data=child(x,'indices'),child(x,'data')
        lo,hi=map(int,ptr[gene:gene+2])
        values=[0]*(end-start)
        for pos in range(lo,hi,32768):
            ix=indices[pos:min(pos+32768,hi)]
            matches=np.flatnonzero((ix>=start)&(ix<end))
            for i in matches: values[int(ix[i])-start]+=data[pos+int(i)].item()
        return values
    if layout not in ('csr-row','10x-csc'): raise ValueError('此稀疏矩阵编码尚未支持。')
    return [sparse_get(x,cell,gene) for cell in range(start,end)]


def special(p,q,adata,root):
    tenx=not adata
    if tenx:
        x=child(root,'matrix')
        feature=child(x,'features')
        genes=child(feature,'name')
        gene_ids=child(feature,'id') if 'id' in feature else None
        cells=child(x,'barcodes')
        nvar,nobs=map(int,child(x,'shape')[:2]);layout='10x-csc'
        desc=f'10x HDF5：{nvar} 个特征 × {nobs} 个条形码。'
        fields=[]
        for folder in (p.parent/'spatial',p.parent.parent/'spatial'):
            pos=next((folder/name for name in ('tissue_positions.csv','tissue_positions_list.csv','tissue_positions.parquet') if (folder/name).is_file()),None)
            if pos: desc+='\n空间坐标 spatial/'+pos.name; break
    else:
        obs,var=child(root,'obs'),child(root,'var')
        genes,cells=frame_index(var),frame_index(obs)
        gene_ids=None
        nobs,nvar=len(cells),len(genes)
        fields=[value(s) for s in obs.attrs.get('column-order',list(obs.keys())) if value(s)!=cells.name.rsplit('/',1)[-1]]
        desc=f'AnnData：{nobs} 个细胞 × {nvar} 个特征。obs 字段：'+', '.join(fields[:100])
        layers = child(root,'layers') if 'layers' in root else {}
        raw = child(root,'raw') if 'raw' in root else None
        members = (['X'] if 'X' in root else []) + ['layers/'+k for k in layers]
        if isinstance(raw,h5py.Group) and 'X' in raw and 'var' in raw: members.append('raw/X')
        desc += '\n表达矩阵：' + (', '.join(members[:50]) or '未保存')
        if 'obsm' in root:
            coords=child(root,'obsm')
            desc+='\nobsm：'+', '.join(islice(coords.keys(),60))
        x=None
        if q.get('column') and not q['query']: return grouped(obs,q['column'],nobs,q,p.name+' · /obs')
    if q['action']=='inspect' and not q['query']:
        if len(genes): desc+='\n特征示例：'+', '.join(value(g) for g in genes[:8])
        return yielded(desc,p.name+(' · /matrix/shape' if tenx else ' · /obs, /var'))
    start=min(q['offset'],nobs);end=min(start+q['limit'],nobs)
    cursor=end if end<nobs else None
    if q['query']:
        if adata:
            member=q.get('sheet') or ('X' if 'X' in root else 'layers/counts' if 'layers/counts' in members else next(iter(members),None))
            if not member: return yielded(desc+'\n文件未保存可查询的表达矩阵。',p.name+' · /obs, /var')
            if member not in members: raise ValueError('指定的表达层不存在：'+member)
            if member=='raw/X':
                var=child(raw,'var')
                genes=frame_index(var)
        gene=index_of(gene_ids,q['query']) if gene_ids is not None else None
        if gene is None: gene=index_of(genes,q['query'])
        if gene is None and adata:
            for key in ('gene_symbols','gene_symbol','gene_ids','gene_name'):
                if key in var:
                    col=child(var,key)
                    if isinstance(col,h5py.Dataset): gene=index_of(col,q['query'])
                    if gene is not None: break
        if gene is None: return yielded(desc+'\n特征轴没有匹配 '+q['query']+'。',p.name+' · 特征轴')
        if adata:
            x=lookup(root,member)
            layout='dense' if isinstance(x,h5py.Dataset) else {'csr_matrix':'csr-row','csc_matrix':'csc-column'}.get(value(x.attrs.get('encoding-type','')))
        else: member='matrix'
        vals=expression(x,layout,gene,start,end)
        body='\n'.join(f'{value(c)}\t{v}' for c,v in zip(cells[start:end],vals))
        return yielded(desc+f'\n特征 {value(genes[gene])}（{member} 原值）\n条形码\t数值\n'+body,
                       f'{p.name} · /{member} · 特征 {gene+1}，细胞 {start+1}–{end}',cursor)
    cols=fields[:7]
    values=[frame_values(child(obs,col),start,end) for col in cols] if adata else []
    rows=['\t'.join([value(cell),*[v[i] for v in values]]) for i,cell in enumerate(cells[start:end])]
    return yielded(desc+'\n'+'\t'.join(['条形码',*cols])+'\n'+'\n'.join(rows),
                   p.name+(' · /matrix/barcodes' if tenx else ' · /obs')+f' · {start+1}–{end}',cursor)


def matching_vector(group, keys, size):
    named = {k.casefold(): k for k in group}
    for label in keys:
        if label.casefold() in named:
            item = child(group, named[label.casefold()])
            if isinstance(item, h5py.Dataset) and item.shape == (size,):
                yield item


def annotated_matrix(p, q, root, loom):
    """Loom uses feature x cell datasets. SeuratDisk dense matrices are transposed
    on disk for h5py, with dgCMatrix groups retaining feature x cell CSC indices.
    """
    member = q.get('sheet') or ''
    if loom:
        data = child(root, 'matrix')
        if not isinstance(data, h5py.Dataset) or data.ndim != 2:
            return None
        nfeatures, ncells = data.shape
        layer = member or 'matrix'
        if layer != 'matrix' and not layer.startswith('layers/'):
            return None
        data = lookup(root, layer)
        if not isinstance(data, h5py.Dataset) or data.shape != (nfeatures,ncells):
            raise ValueError('Loom 表达层的维度与 /matrix 不一致。')
        meta = child(root, 'col_attrs')
        feature_axes = list(matching_vector(child(root,'row_attrs'),
            ('Accession','GeneID','Gene','GeneName','gene_name','symbol','GeneSymbol','Name'), nfeatures))
        cell_ids = next(matching_vector(meta,('CellID','Barcode','Barcodes','cell_names','obs_names'),ncells),None)
        filename = 'Loom'
    else:
        assays = child(root, 'assays')
        active = np.ravel(root.attrs.get('active.assay', []))
        assay = value(active[0]) if len(active) else next(iter(assays), None)
        selection = member.split('/')
        if len(selection) == 3 and selection[0] == 'assays':
            _, assay, member = selection
        if member and member not in ('data','counts','scale.data'):
            return None
        if assay is None or assay not in assays:
            return None
        group = child(assays, assay)
        mode = member or next((key for key in ('counts','data','scale.data') if key in group),None)
        if mode is None or 'features' not in group:
            return None
        layer = 'assays/' + assay + '/' + mode
        data = child(group, mode)
        feature_key = 'scaled.features' if mode=='scale.data' else 'features'
        if feature_key not in group:
            return None
        axis = child(group, feature_key)
        if not isinstance(axis,h5py.Dataset) or axis.ndim!=1:
            return None
        feature_axes = [axis]
        cell_ids = child(root,'cell.names')
        nfeatures, ncells = len(axis), len(cell_ids)
        meta = child(root,'meta.data') if 'meta.data' in root else None
        if isinstance(data,h5py.Dataset) and data.shape != (ncells,nfeatures):
            raise ValueError('h5Seurat 矩阵的维度与特征、细胞名称不一致。')
        if isinstance(data,h5py.Group):
            if not all(k in data for k in ('indices','indptr','data')) or len(child(data,'indptr')) != ncells+1:
                raise ValueError('h5Seurat 表达层的稀疏列索引与细胞数不一致。')
            if 'dims' in data.attrs and tuple(data.attrs['dims']) != (nfeatures,ncells):
                raise ValueError('h5Seurat 稀疏矩阵声明的维度与轴标签不一致。')
        filename = 'h5Seurat'
    if isinstance(meta,h5py.Dataset):
        fields=list(meta.dtype.names or ())
    else:
        fields=list(meta.keys()) if isinstance(meta,h5py.Group) else []
    desc = (f'{filename}：{nfeatures} 个特征 × {ncells} 个细胞。表达层 /{layer}。'
            + '\n细胞元数据字段：' + (', '.join(fields[:80]) or '未保存'))
    if q.get('column') and not q['query']:
        if meta is None: return yielded(desc,p.name+' · /'+layer)
        return grouped(meta,q['column'],ncells,q,p.name+' · '+meta.name)
    if q['action']=='inspect' and not q['query']:
        if feature_axes:
            desc += '\n特征示例：' + ', '.join(value(x) for x in feature_axes[0][:8])
        return yielded(desc,p.name+' · /'+layer)
    start = min(q['offset'],ncells)
    end = min(start+q['limit'],ncells)
    cursor = end if end<ncells else None
    names = [value(x) for x in cell_ids[start:end]] if cell_ids is not None else [f'细胞列 {i+1}' for i in range(start,end)]
    if q['query']:
        if not feature_axes:
            return yielded(desc+'\n文件没有保存可按名称匹配的基因字段，可按内部路径读取矩阵行。',p.name+' · /row_attrs')
        gene = next((hit for axis in feature_axes if (hit := index_of(axis,q['query'])) is not None), None)
        if gene is None:
            return yielded(desc+'\n未找到指定的特征。',p.name+' · /'+layer)
        if loom: vals=data[gene,start:end]
        elif isinstance(data,h5py.Dataset): vals=data[start:end,gene]
        else: vals=expression(data,'10x-csc',gene,start,end)
        rows = [f'{name}\t{v}' for name,v in zip(names,vals)]
        return yielded(desc+'\n'+q['query']+' 原值\n细胞\t数值\n'+'\n'.join(rows),
                       f'{p.name} · /{layer} · 特征 {gene+1}，细胞 {start+1}–{end}',cursor)
    columns = fields[:6]
    vals=[]
    for col in columns:
        if isinstance(meta,h5py.Dataset):
            vals.append([value(v) for v in meta.fields(col)[start:end]])
        else:
            vals.append(frame_values(child(meta,col),start,end))
    rows = ['\t'.join([name,*[v[i] for v in vals]]) for i,name in enumerate(names)]
    return yielded(desc+'\n'+'\t'.join(['细胞',*columns])+'\n'+'\n'.join(rows),p.name+f' · 细胞 {start+1}–{end}',cursor)


def read_hdf(p,q):
    with h5py.File(p,'r') as root:
        member=(q.get('sheet') or '').strip('/')
        q={**q,'sheet':member}
        adata='obs' in root and 'var' in root
        tenx='matrix' in root and isinstance(child(root,'matrix'),h5py.Group) and all(s in child(root,'matrix') for s in ('shape','features','barcodes','indptr'))
        if (adata or tenx) and (not member or (adata and q['query'] and (member in ('X','raw/X') or member.startswith('layers/')))):
            return special(p,q,adata,root)
        ext=p.suffix.lower()
        loom=ext=='.loom' and all(k in root for k in ('matrix','row_attrs','col_attrs'))
        seurat=ext=='.h5seurat' and all(k in root for k in ('assays','cell.names'))
        if (loom or seurat) and (not member or q['query']):
            answer=annotated_matrix(p,q,root,loom)
            if answer is not None: return answer
        obj=lookup(root,member or '/')
        where=p.name+' · '+obj.name
        if isinstance(obj,h5py.Group):
            start=q['offset']; limit=q['limit']
            names=[k for k in islice((k for k in obj if q['query'].casefold() in k.casefold()),start,start+limit+1)]
            out=[]
            for key in names[:limit]:
                try: node=child(obj,key)
                except ValueError: out.append(key+' · 外部或符号引用');continue
                out.append(key+(' · 分组' if isinstance(node,h5py.Group) else ' · '+str(node.shape)+' '+str(node.dtype)))
            return yielded('HDF5 成员（传 sheet 指定成员路径可继续读取）\n'+'\n'.join(out),where,start+limit if len(names)>limit else None)
        if q['action']=='inspect': return yielded('形状 '+str(obj.shape)+'；数据类型 '+str(obj.dtype),where)
        if not obj.shape: return yielded(value(obj[()])[:1200],where)
        start=q['offset'];end=min(start+q['limit'],len(obj))
        if obj.ndim>2: tail=(slice(0,4),)+(0,)*(obj.ndim-2)
        elif obj.ndim==2: tail=(slice(0,8),)
        else: tail=()
        values=obj[(slice(start,end),)+tail]
        body='\n'.join(str(i)+'\t'+value(v)[:1200] for i,v in enumerate(values,start+1))
        return yielded(f'形状 {obj.shape}，按首轴取行，后续轴显示范围 {tail}。\n'+body,where,end if end<len(obj) else None)
