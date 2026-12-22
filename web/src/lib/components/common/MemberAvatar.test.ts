import { fireEvent, render } from '@testing-library/svelte'
import { describe, expect, it } from 'vitest'
import MemberAvatar from './MemberAvatar.svelte'

describe('MemberAvatar', () => {
  it('shows the picture without a referrer', () => {
    const { container } = render(MemberAvatar, {
      name: 'Ada Lovelace',
      avatarUrl: 'https://id.example/ada.png',
    })
    const image = container.querySelector('img')
    expect(image).not.toBeNull()
    expect(image).toHaveAttribute('src', 'https://id.example/ada.png')
    expect(image).toHaveAttribute('alt', '')
    expect(image).toHaveAttribute('referrerpolicy', 'no-referrer')
    expect(container).not.toHaveTextContent('A')
  })
  it('falls back to the letter when the picture fails to load', async () => {
    const { container } = render(MemberAvatar, {
      name: 'ada',
      avatarUrl: 'https://id.example/ada.png',
    })
    const image = container.querySelector('img') as HTMLImageElement
    await fireEvent.error(image)
    expect(container.querySelector('img')).toBeNull()
    expect(container).toHaveTextContent('A')
  })
  it('shows the letter without a picture or for a non-http picture', () => {
    const plain = render(MemberAvatar, { name: 'grace' })
    expect(plain.container.querySelector('img')).toBeNull()
    expect(plain.container).toHaveTextContent('G')

    const unsafe = render(MemberAvatar, {
      name: 'Alan',
      avatarUrl: 'javascript:alert(1)',
    })
    expect(unsafe.container.querySelector('img')).toBeNull()
    expect(unsafe.container).toHaveTextContent('A')
  })

  it('tries a new picture after the previous one failed', async () => {
    const { container, rerender } = render(MemberAvatar, {
      name: 'ada',
      avatarUrl: 'https://id.example/old.png',
    })
    await fireEvent.error(container.querySelector('img') as HTMLImageElement)
    expect(container.querySelector('img')).toBeNull()

    await rerender({ name: 'ada', avatarUrl: 'https://id.example/new.png' })
    expect(container.querySelector('img')).toHaveAttribute(
      'src',
      'https://id.example/new.png',
    )
  })

  it('shows a same-origin uploaded avatar path', () => {
    const uploaded = `/api/avatars/${'a'.repeat(64)}.png`
    const { container } = render(MemberAvatar, {
      name: 'Ada Lovelace',
      avatarUrl: uploaded,
    })
    expect(container.querySelector('img')).toHaveAttribute('src', uploaded)
  })
})
