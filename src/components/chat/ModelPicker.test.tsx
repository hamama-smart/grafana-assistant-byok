import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import type { ModelOption } from '../../assistant/backendClient';
import { ModelList, priceText, searchModels } from './ModelPicker';

const models: ModelOption[] = [
  { id: 'z/other', label: 'Other One', promptPrice: 3, completionPrice: 15, contextLength: 200000 },
  { id: 'a/ours', label: 'Ours', recommended: true, vision: true },
  ...Array.from({ length: 150 }, (_, i) => ({ id: `many/m${i}`, label: `Many ${i}` })),
];
const options = () => screen.getAllByRole('option').map((o) => o.title);

describe('model picker', () => {
  it('lists the recommended models first and says what the others cost', () => {
    const onOpen = jest.fn();
    render(<ModelList models={models} value="z/other" defaultModel="a/ours" onChange={jest.fn()} onOpen={onOpen} />);
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(options().slice(0, 2)).toEqual(['a/ours', 'z/other']);
    expect(screen.getByRole('option', { name: /Other One/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('$3 in / $15 out per M tokens · 200k context')).toBeInTheDocument();
    expect(screen.getByRole('option', { name: /Ours/ })).toHaveTextContent('Default');
    expect(screen.getByText('52 more. Search to find them.')).toBeInTheDocument();
  });

  it('searches names and IDs, and picks with the keyboard', () => {
    const onChange = jest.fn();
    render(<ModelList models={models} onChange={onChange} />);
    const search = screen.getByLabelText('Search models');
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.change(search, { target: { value: 'ONE z/' } });
    expect(options()).toEqual(['z/other']);
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(onChange).toHaveBeenLastCalledWith('z/other');
    fireEvent.change(search, { target: { value: '' } });
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    fireEvent.keyDown(search, { key: 'ArrowUp' });
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(onChange).toHaveBeenLastCalledWith('a/ours');
  });

  it('lets only a choice close the dropdown around it', () => {
    const outside = jest.fn();
    render(
      <div onClick={outside}>
        <ModelList models={models} onChange={jest.fn()} />
      </div>
    );
    fireEvent.click(screen.getByLabelText('Search models'));
    expect(outside).not.toHaveBeenCalled();
    fireEvent.click(screen.getAllByRole('option')[0]);
    expect(outside).toHaveBeenCalledTimes(1);
  });

  it('knows free models from ones without a price', () => {
    expect(priceText({ id: 'x', promptPrice: 0, completionPrice: 0 })).toBe('Free');
    expect(priceText({ id: 'x' })).toBe('');
    expect(searchModels(models, ' ')).toHaveLength(models.length);
  });
});
