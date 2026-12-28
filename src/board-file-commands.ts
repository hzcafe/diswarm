import { z } from 'zod';
import { boardBearer } from './board-agent-access.js';
import type { BoardFiles } from './board-files.js';
import { boardFileResponse, postUpload, type FileUpload } from './board-file-transfer.js';
import { boundedBody } from './bounded-stream.js';
import { commandRoute, checked } from './validation.js';
import { filesUsage } from './board-request.js';

const invalid = 'File command unavailable. Use board ' + filesUsage;
const text = z.string().min(1);
const id = text.regex(/^[1-9]\d*$/).transform(Number).pipe(z.int().positive());
const upload = z.tuple([text, id.optional()]);
const details = z.object({ args: z.array(text), request: text.max(128) });
type Context = { files: BoardFiles; who: { credential: string }; request: string };
const route = commandRoute<Context>(invalid);

function scope(files: BoardFiles, post: string) {
  const value = files.scope(post);
  if (!value) throw new Error('File or task unavailable. Reopen Files.');
  return value;
}
async function download({ files, who }: Context, ref: number, post?: string) {
  const file = await files.download(who, ref, post ? scope(files,post) : undefined);
  return boardFileResponse(file.bytes,file.hash);
}
const commands = new Map<string, (context: Context, args: string[]) => Promise<unknown>>([
  ['list', route(z.tuple([z.string().optional(),text.optional()]), ({ files, who },[prefix,after]) => files.list(who,prefix,after))],
  ['get', route(z.tuple([id]), (c,[version]) => download(c,version))],
  ['remove', route(z.tuple([id]), ({ files, who, request },[version]) => files.remove(who,version,request))],
  ['share', route(z.tuple([id,text]), ({ files, who, request },[version,post]) => files.share(who,version,scope(files,post),request))],
  ['remove-folder', route(z.tuple([text,text]), ({ files, who, request },[path,revision]) => files.removeFolder(who,path,revision,request))],
  ['withdraw', route(z.tuple([id]), ({ files, who, request },[version]) => files.withdraw(who,version,request))],
  ['shared', route(z.tuple([text,id.optional()]), ({ files, who },[post,after]) => files.shared(who,scope(files,post),after))],
  ['download', route(z.tuple([text,id]), (c,[post,share]) => download(c,share,post))]
]);

export function fileCommand(files: BoardFiles | undefined, credential: string | undefined, request: string, [verb = '', ...args]: string[]) {
  const run = commands.get(verb);
  if (!files || !credential || !run) throw new Error(invalid);
  return run({ files, who: { credential }, request },args);
}

export async function filesUpload(req: Request, files: BoardFiles) {
  try {
    const credential = boardBearer(req.headers.get('authorization'));
    const raw = req.headers.get('x-diswarm-message');
    if (!credential || req.method !== 'POST' || !raw || raw.length > 4096) throw new Error(invalid);
    const { args, request } = checked(details, JSON.parse(Buffer.from(raw,'base64url').toString('utf8')),invalid);
    const [path, expected] = checked(upload,args,invalid);
    return Response.json(await files.put({ credential },{ path,expected,request },limit => boundedBody(req,limit)));
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : invalid },{ status:400 });
  }
}

export function uploadPersonalFile(input: FileUpload, [,verb,...args]: string[], request: string) {
  if (verb !== 'put' || input.file === '-') throw new Error(invalid);
  checked(upload,args,invalid);
  return postUpload('files',input,{ args, request });
}
