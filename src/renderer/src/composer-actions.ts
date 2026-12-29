import { menuKeys } from './anchored-menu'

const actions = document.querySelector<HTMLElement>('#composer-actions')
const chooseFile = actions?.querySelector<HTMLButtonElement>('#composer-choose-file')
const fileInput = actions?.querySelector<HTMLInputElement>('#composer-file-input')

function closeActionsPopover(): void {
  if (!actions) return
  try {
    if (typeof actions.hidePopover === 'function' && actions.matches(':popover-open')) {
      actions.hidePopover()
    }
  } catch {
    // Ignore environments without Popover API
  }
}

if (actions && chooseFile && fileInput) {
  const add = document.querySelector<HTMLButtonElement>('.composer-add')
  if (add) menuKeys(actions, add)
  const pickFile = (): void => {
    closeActionsPopover()
    fileInput.click()
  }
  chooseFile.addEventListener('click', pickFile)
  document.querySelector('#starter-file')?.addEventListener('click', pickFile)
  fileInput.addEventListener('change', () => {
    if (!fileInput.files?.length) return
    const files = Array.from(fileInput.files)
    fileInput.value = ''
    document.dispatchEvent(new CustomEvent('zipply:composer-add-files', { detail: { files } }))
    closeActionsPopover()
  })
}
