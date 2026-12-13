import os, struct, sys
ROOT=sys.argv[1]
OLD=b'/data/data/com.termux/files/usr'
patched=skipped=0
for dirpath, dirs, files in os.walk(ROOT):
    for fn in files:
        p=os.path.join(dirpath,fn)
        if os.path.islink(p): continue
        try:
            with open(p,'r+b') as f:
                head=f.read(64)
                if len(head)<64 or head[:4]!=b'\x7fELF': continue
                is64=head[4]==2; le=head[5]==1
                en='<' if le else '>'
                if is64:
                    e_phoff=struct.unpack(en+'Q',head[32:40])[0]
                    e_phentsize,e_phnum=struct.unpack(en+'HH',head[54:58])
                else:
                    e_phoff=struct.unpack(en+'I',head[28:32])[0]
                    e_phentsize,e_phnum=struct.unpack(en+'HH',head[42:46])
                loads=[]; dyn=None
                for i in range(e_phnum):
                    f.seek(e_phoff+i*e_phentsize); ph=f.read(e_phentsize)
                    if is64:
                        p_type=struct.unpack(en+'I',ph[0:4])[0]
                        p_offset,p_vaddr=struct.unpack(en+'QQ',ph[8:24]); p_filesz=struct.unpack(en+'Q',ph[32:40])[0]
                    else:
                        p_type,p_offset,p_vaddr=struct.unpack(en+'III',ph[0:12])
                        p_filesz=struct.unpack(en+'I',ph[16:20])[0]
                    if p_type==1: loads.append((p_vaddr,p_offset,p_filesz))
                    if p_type==2: dyn=(p_offset,p_filesz)
                if not dyn: continue
                def v2o(v):
                    for va,off,sz in loads:
                        if va<=v<va+sz: return off+(v-va)
                    return None
                strtab=None; runpaths=[]
                entsz=16 if is64 else 8
                for i in range(dyn[1]//entsz):
                    f.seek(dyn[0]+i*entsz); e=f.read(entsz)
                    if is64: tag,val=struct.unpack(en+'qQ',e)
                    else: tag,val=struct.unpack(en+'iI',e)
                    if tag==0: break
                    if tag==5: strtab=val
                    if tag in (15,29): runpaths.append(val)
                if strtab is None or not runpaths: continue
                so=v2o(strtab)
                if so is None: continue
                rel=os.path.relpath(os.path.join(ROOT,'lib'),dirpath)
                new=('$ORIGIN/'+rel).encode()
                for rp in runpaths:
                    off=so+rp
                    f.seek(off); s=f.read(200).split(b'\0')[0]
                    if not s.startswith(OLD): continue
                    if len(new)>len(s):
                        skipped+=1; continue
                    f.seek(off); f.write(new+b'\0'*(len(s)-len(new)))
                    patched+=1
        except Exception as e:
            print('ERR',p,e)
print(f'patched={patched} skipped_long={skipped}')
