import { windowService } from './services/windowService'

document.querySelector('#window-minimize')?.addEventListener('click', windowService.minimize)
document.querySelector('#window-maximize')?.addEventListener('click', windowService.maximize)
document.querySelector('#window-close')?.addEventListener('click', windowService.close)
