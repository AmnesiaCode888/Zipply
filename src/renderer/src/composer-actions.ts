const actions = document.querySelector<HTMLElement>('#composer-actions')
const chooseFile = actions?.querySelector<HTMLButtonElement>('#composer-choose-file')
const fileInput = actions?.querySelector<HTMLInputElement>('#composer-file-input')

if (actions && chooseFile && fileInput) {
  chooseFile.addEventListener('click', () => fileInput.click())
  fileInput.addEventListener('change', () => {
    if (!fileInput.files?.length) return
    const files = Array.from(fileInput.files)
    fileInput.value = ''
    document.dispatchEvent(new CustomEvent('zipply:composer-add-files', { detail: { files } }))
    try {
      if (typeof actions.hidePopover === 'function' && actions.matches(':popover-open')) {
        actions.hidePopover()
      }
    } catch {
      // Ignore environments without Popover API
    }
  })
}
