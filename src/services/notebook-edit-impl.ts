import type { NotebookFileServiceShape } from "./NotebookFileService.js"
import type { PathServiceShape } from "./PathService.js"
import type { PermissionServiceShape } from "./PermissionService.js"
import type { NotebookEditServiceShape } from "./NotebookEditService.js"
import { makeEditCell } from "./notebook-edit-edit.js"
import { makeInsertCell } from "./notebook-edit-insert.js"
import { makeDeleteCell } from "./notebook-edit-delete.js"
import { makeMoveCell } from "./notebook-edit-move.js"

export const makeEditImpl = (
  pathSvc: PathServiceShape,
  fileSvc: NotebookFileServiceShape,
  permSvc: PermissionServiceShape
): NotebookEditServiceShape => ({
  editCell: makeEditCell(pathSvc, fileSvc, permSvc),
  insertCell: makeInsertCell(pathSvc, fileSvc, permSvc),
  deleteCell: makeDeleteCell(pathSvc, fileSvc, permSvc),
  moveCell: makeMoveCell(pathSvc, fileSvc, permSvc)
})
