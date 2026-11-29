import { useLocation } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import logo from '../assets/logo-zzzflix.webp'

function HeroLogo() {
  const { pathname } = useLocation()
  const { t } = useTranslation()

  if (pathname.startsWith('/titulo/')) {
    return null
  }

  return (
    <>
      <img src={logo} alt="zzzflix" className="hero-logo" />
      {pathname === '/' && <p className="hero-tagline">{t('hero.tagline')}</p>}
    </>
  )
}

export default HeroLogo