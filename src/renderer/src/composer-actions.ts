import { resolveTargetFileIcon } from './file-icons'

const actions = document.querySelector<HTMLElement>('#composer-actions')
const chooseFile = actions?.querySelector<HTMLButtonElement>('#composer-choose-file')
const fileInput = actions?.querySelector<HTMLInputElement>('#composer-file-input')
const fileList = actions?.querySelector<HTMLElement>('.composer-files')

if (actions && chooseFile && fileInput && fileList) {
  const createFileRow = (fileName: string): HTMLLIElement => {
    const row = document.createElement('li')
    row.className = 'composer-file'

    const name = document.createElement('span')
    name.className = 'composer-file-name'
    const fileBadge = resolveTargetFileIcon(fileName)
    if (fileBadge?.url) {
      const badgeImg = document.createElement('img')
      badgeImg.className = 'activity-file-icon'
      badgeImg.src = fileBadge.url
      badgeImg.alt = ''
      badgeImg.draggable = false
      name.append(badgeImg)
    }
    name.append(document.createTextNode(fileName))
    name.title = fileName

    const remove = document.createElement('button')
    remove.className = 'composer-file-remove'
    remove.type = 'button'
    remove.ariaLabel = `Убрать файл ${fileName}`
    const icon = document.createElement('span')
    icon.className = 'ui-icon pack-icon icon-close'
    icon.ariaHidden = 'true'
    remove.append(icon)
    remove.addEventListener('click', () => {
      const neighbor = row.nextElementSibling ?? row.previousElementSibling
      const next = neighbor?.querySelector<HTMLButtonElement>('.composer-file-remove') ?? chooseFile
      row.remove()
      next.focus()
    })

    row.append(name, remove)
    return row
  }

  chooseFile.addEventListener('click', () => fileInput.click())
  fileInput.addEventListener('change', () => {
    if (!fileInput.files?.length) return
    const rows = document.createDocumentFragment()
    for (const file of fileInput.files) rows.append(createFileRow(file.name))
    fileInput.value = ''
    fileList.append(rows)
    actions.scrollTop = actions.scrollHeight
  })
}
